import test from "node:test";
import assert from "node:assert/strict";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {writeFile} from "node:fs/promises";
import {dirname,join} from "node:path";
import {fileURLToPath} from "node:url";
import {intake} from "../src/office/intake.js";
import {publish,verify} from "../src/office/certificates.js";
import {
  reviewRequest,review,sealReview,verifyReview,loadReviewContext,
  collectBatches,factsFromBatches,remedyFor,type ReviewRequest
} from "../src/office/review.js";
import {Timetable} from "../src/network/timetable.js";
import {TableReader} from "../src/stream/table.js";
import {Bundles,type Batch} from "../src/stream/bundle.js";
import {times,model,issued,board,issue,pack,folder,put} from "./fixture.js";

const runExec=promisify(execFile);
const cliPath=join(dirname(fileURLToPath(import.meta.url)),"..","src","cli.js");
const repoRoot=join(dirname(cliPath),"..","..");

async function boardPoint(buffer:Buffer,ticket:string,trip:string){
  const reader=new TableReader();
  const batches:Batch[]=[];
  const groups=new Bundles(batch=>batches.push(batch));
  reader.push(buffer,row=>groups.row(row));
  reader.finish();
  groups.finish(reader.offset);
  const event=batches.flatMap(b=>b.records).find(e=>e.kind==="board"&&e.ticket===ticket&&e.trip===trip);
  assert.ok(event&&event.kind==="board");
  return {point:event.point,batches};
}

/** 样例线路上的既定冲突：Alpha 前段 Shuttle 已乘，后段 River 被调度按未到释放，
 *  随后 Beta 的新票重新承诺并实际乘上 River，Gamma 乘 Later 完成旧结算。 */
function fixtureTape(){
  return Buffer.concat([
    issued(),
    pack("North1","NorthCar",1,[board("Alpha","Shuttle","Gate",10)]),
    pack("Desk2","Desk",2,[issue("Beta",2,0,26,34,"Dock","Ice")]),
    pack("River1","RiverCar",1,[board("Beta","River","Dock",27,1)]),
    pack("Desk3","Desk",3,[issue("Gamma",1,0,28,65)]),
    pack("Loop1","LoopCar",1,[board("Gamma","Later","Gate",44,1)])
  ]);
}
function fixtureLate(at=26,ready=1,source="RiverCar",sequence=2){
  return pack("River2",source,sequence,[board("Alpha","River","Dock",at,ready)]);
}
const fixtureFilter={title:"冬节接驳核账",party:null};

test("迟到核销区分现场与受理时刻，补记真实乘车且只结算一次",()=>folder(async dir=>{
  const tape=fixtureTape();
  const tapePath=await put(dir,"tape.tsv",tape);
  const late=fixtureLate();
  const latePath=await put(dir,"late.tsv",late);
  const {point}=await boardPoint(late,"Alpha","River");
  const schedule=model();
  const data=await intake(tapePath,schedule,8192,false);
  const oldReceipt=publish(data,fixtureFilter);
  assert.equal(oldReceipt.travelFare,710);
  assert.equal(verify(data,oldReceipt).verified,true);

  const request=reviewRequest({title:"末班车迟到核销复核",at:48,
    items:[{ticket:"Alpha",trip:"River",stop:"Dock",material:point}],choice:null});
  const ctx=await loadReviewContext(latePath,oldReceipt);
  const decision=review(data,request,ctx);

  assert.equal(decision.complete,true);
  assert.equal(decision.items[0].status,"backposted");
  assert.equal(decision.items[0].boardingAt,26,"现场上车时刻取自 board 行");
  assert.equal(decision.items[0].receivedAt,48,"资料受理时刻取自复核请求");
  assert.equal(decision.newlySettledFare,170,"仅补记原后段费用");
  assert.equal(decision.totalFare,880);
  assert.equal(decision.old?.verified,true);

  const alpha=data.desk.tickets.get("Alpha");
  assert.equal(alpha.status,"complete");
  assert.deepEqual(alpha.itinerary.map(c=>[c.segment.trip,c.state,c.usedAt,c.receivedAt]),
    [["Shuttle","boarded",10,10],["River","boarded",26,48]]);
  assert.equal(alpha.itinerary[1].evidence?.sha256,point.sha256);

  // 另一人的新票与实际乘车始终有效，没有被撤销或改写
  const beta=data.desk.tickets.get("Beta");
  assert.equal(beta.status,"complete");
  assert.equal(beta.itinerary[0].state,"boarded");
  assert.equal(beta.itinerary[0].usedAt,27);
  const river=data.desk.tickets.loads.report(schedule.trip("River"))[0];
  assert.deepEqual(river.used,{places:4,chairs:1},"Alpha 补记与 Beta 实乘合计，容量如实呈现");
  assert.deepEqual(river.reserved,{places:0,chairs:0});
  const commitment=decision.continuation.Alpha.originals[0];
  assert.equal(commitment.recommitted,true);
  assert.deepEqual(commitment.others.map(o=>o.ticket),["Beta"]);

  // 按线路结算：River 段两组合计 340，Alpha 的 170 只计一次
  const riverLine=decision.settlement.find(row=>row.line==="River")!;
  assert.equal(riverLine.fare,340);
  assert.equal(riverLine.passengers,4);

  // 同一来件再次补送：幂等，不再产生费用
  const repeat=review(data,request,{facts:ctx.facts,bytes:ctx.bytes});
  assert.equal(repeat.items[0].status,"duplicate");
  assert.equal(repeat.newlySettledFare,0);
  assert.equal(repeat.settlement.find(row=>row.line==="River")!.fare,340);
  assert.equal(data.desk.tickets.get("Alpha").itinerary[1].evidence?.sha256,point.sha256);

  // 改办依据可在全新接收的资料上复算，旧凭单仍可独立复验
  const fresh=await intake(tapePath,schedule,8192,false);
  const sealed=sealReview(fresh,request,await loadReviewContext(latePath,oldReceipt));
  const checked=verifyReview(await intake(tapePath,schedule,8192,false),request,
    await loadReviewContext(latePath,oldReceipt),sealed);
  assert.equal(checked.verified,true);
  assert.equal(checked.signature,sealed.signature);
  assert.equal(verify(await intake(tapePath,schedule,8192,false),oldReceipt).verified,true);
}));

test("迟到资料分段未齐时整批保持原结算，不提前标有效后段",()=>folder(async dir=>{
  const tapePath=await put(dir,"tape.tsv",fixtureTape());
  const late=fixtureLate();
  const latePath=await put(dir,"late.tsv",late);
  const {point}=await boardPoint(late,"Alpha","River");
  const schedule=model();
  const data=await intake(tapePath,schedule,8192,false);
  const before=JSON.stringify(data.desk.tickets.get("Alpha").itinerary);
  const loadsBefore=JSON.stringify(data.desk.tickets.loads.report(schedule.trip("River"))[0]);

  // 两条引用中一条摘要不符：资料仍处分段/待核状态
  const request=reviewRequest({title:"分段收件",at:48,items:[
    {ticket:"Alpha",trip:"River",stop:"Dock",material:point},
    {ticket:"Alpha",trip:"River",stop:"Dock",material:{...point,sha256:"0".repeat(64)}}
  ],choice:null});
  const ctx=await loadReviewContext(latePath);
  const decision=review(data,request,ctx);
  assert.equal(decision.complete,false);
  assert.deepEqual(decision.items.map(i=>i.status),["pending","unverified"]);
  assert.equal(JSON.stringify(data.desk.tickets.get("Alpha").itinerary),before);
  assert.equal(JSON.stringify(data.desk.tickets.loads.report(schedule.trip("River"))[0]),loadsBefore);
  assert.equal(data.desk.tickets.get("Alpha").status,"missed");
  assert.throws(()=>sealReview(data,request,ctx),{code:"review_pending"});

  // 引用不存在的物理行同样不得落账
  const ghost=reviewRequest({title:"缺段",at:48,items:[
    {ticket:"Alpha",trip:"River",stop:"Dock",material:{...point,from:9_000_000,to:9_000_030,row:9,sha256:"a".repeat(64)}}
  ],choice:null});
  const ghostDecision=review(data,ghost,await loadReviewContext(latePath));
  assert.equal(ghostDecision.items[0].status,"unverified");
  assert.equal(data.desk.tickets.get("Alpha").itinerary[1].state,"missed");
}));

test("现场时刻越界、换乘不足、来源无权或设备未就绪都不能补记",()=>folder(async dir=>{
  const tapePath=await put(dir,"tape.tsv",fixtureTape());
  const schedule=model();
  const ctxFor=async(late:Buffer)=>{
    const path=await put(dir,`late-${late.length}-${late.toString("utf8").length}.tsv`,late);
    const {point}=await boardPoint(late,"Alpha","River");
    return {path,point,ctx:await loadReviewContext(path)};
  };
  const cases:[Buffer,string,string][]=[
    [fixtureLate(28),"boarding_time","晚于发车的现场核销"],
    [fixtureLate(25),"transfer_time","换乘时间不足"],
    [fixtureLate(26,1,"NorthCar"),"onboard_source","来源无权核销 River"],
    [fixtureLate(26,0),"chair_unready","辅助设备未就绪"]
  ];
  for(const [late,code,label] of cases){
    const {point,ctx}=await ctxFor(late);
    const data=await intake(tapePath,schedule,8192,false);
    const request=reviewRequest({title:label,at:48,
      items:[{ticket:"Alpha",trip:"River",stop:"Dock",material:point}],choice:null});
    const decision=review(data,request,ctx);
    assert.equal(decision.complete,false,label);
    assert.equal(decision.items[0].status,"rejected",label);
    assert.equal(decision.items[0].code,code,`${label} -> ${decision.items[0].code}`);
    assert.equal(data.desk.tickets.get("Alpha").itinerary[1].state,"missed",label);
    assert.equal(data.desk.tickets.get("Alpha").itinerary[1].usedAt,28,"原错过判定时刻保留");
  }
}));

function remedyTimes(){
  return {festival:"Review",stops:[
    {id:"A",label:"起点",stepFree:true,minimum:0},
    {id:"B",label:"换乘",stepFree:true,minimum:1},
    {id:"C",label:"终点",stepFree:true,minimum:0}],
    trips:[
      {id:"Front",line:"L1",places:6,chairs:1,fare:100,calls:[
        {stop:"A",arrive:10,depart:10},{stop:"B",arrive:20,depart:21}]},
      {id:"Last",line:"L2",places:4,chairs:1,fare:170,calls:[
        {stop:"B",arrive:27,depart:27},{stop:"C",arrive:34,depart:34}]},
      {id:"Next",line:"L3",places:4,chairs:1,fare:200,calls:[
        {stop:"B",arrive:50,depart:50},{stop:"C",arrive:58,depart:58}]},
      {id:"Extra",line:"L4",places:5,chairs:1,fare:300,calls:[
        {stop:"A",arrive:40,depart:40},{stop:"C",arrive:55,depart:55}]}],
    walks:[],
    sources:[
      {id:"Desk",dispatch:true,boarding:[]},
      {id:"FrontCar",dispatch:false,boarding:["Front"]},
      {id:"LastCar",dispatch:false,boarding:["Last","Next"]},
      {id:"LoopCar",dispatch:false,boarding:["Extra"]}]
  };
}
function remedyTape(){
  return Buffer.concat([
    pack("D1","Desk",1,[issue("Alpha",2,1,1,70,"A","C")]),
    pack("F1","FrontCar",1,[board("Alpha","Front","A",10,1)]),
    pack("D2","Desk",2,[issue("Beta",2,0,26,40,"B","C")]),
    pack("L1","LastCar",1,[board("Beta","Last","B",27,1)]),
    pack("D3","Desk",3,[issue("Gamma",1,0,28,70,"A","C")]),
    pack("E1","LoopCar",1,[board("Gamma","Extra","A",40,1)])
  ]);
}

test("原后段已重新承诺时，改乘选择同时核对可达性与当班容量并取得新承诺",()=>folder(async dir=>{
  const schedule=new Timetable(remedyTimes());
  const tapePath=await put(dir,"tape.tsv",remedyTape());
  const late=pack("L2","LastCar",2,[board("Alpha","Last","B",26,1)]);
  const latePath=await put(dir,"late.tsv",late);
  const {point}=await boardPoint(late,"Alpha","Last");
  const data=await intake(tapePath,schedule,8192,false);
  const oldReceipt=publish(data,{title:"改乘旧凭单",party:null});
  assert.equal(oldReceipt.travelFare,570);

  // 只读评估：旅客最后确证在 B@20，受理时刻 45；Next B50 可换乘，容量充足；
  // 原 Last 段已被 Beta（2 人）重新承诺并实乘
  const assessment=remedyFor(data,"Alpha",45);
  assert.equal(assessment.canNext,true);
  assert.equal(assessment.lastStop,"B");
  const option=assessment.options.find(o=>o.trip==="Next")!;
  assert.ok(option);
  assert.equal(option.depart,50);
  assert.deepEqual(option.required,{places:2,chairs:1});
  assert.deepEqual(option.room,{places:4,chairs:1});
  assert.equal(option.feasible,true);
  assert.equal(assessment.originals[0].recommitted,true);
  assert.deepEqual(assessment.originals[0].others.map(o=>o.ticket),["Beta"]);

  // 迟到资料无法验证（摘要不符）→ 原结算不动；旅客明确选择改乘 Next，
  // 复核台按当前真实容量为旧票追加新票段并完成承诺
  const request:ReviewRequest=reviewRequest({title:"无法兑现原后段",at:45,items:[
    {ticket:"Alpha",trip:"Last",stop:"B",material:{...point,sha256:"0".repeat(64)}}],
    choice:{action:"rebook",ticket:"Alpha",trip:"Next"}});
  const decision=review(data,request,await loadReviewContext(latePath,oldReceipt));
  assert.equal(decision.complete,false);
  assert.equal(decision.items[0].status,"unverified");
  assert.equal(decision.choice?.ok,true);
  assert.deepEqual(decision.choice.added.map(c=>c.trip),["Next"]);
  const alpha=data.desk.tickets.get("Alpha");
  assert.equal(alpha.itinerary[1].state,"missed","原后段维持错过，不被改成有效");
  const rebooked=alpha.itinerary[2];
  assert.equal(rebooked.segment.trip,"Next");
  assert.equal(rebooked.state,"reserved","新后段只有在取得容量承诺后才标为有效");
  assert.equal(rebooked.receivedAt,45);
  assert.ok(rebooked.endorsement);
  const nextLoads=data.desk.tickets.loads.report(schedule.trip("Next"))[0];
  assert.deepEqual(nextLoads.reserved,{places:2,chairs:1});
  assert.deepEqual(nextLoads.room,{places:2,chairs:0});
  // 新票段未核销，不计服务费用；原结算仍是 570
  assert.equal(decision.totalFare,570);

  // 改办依据可封口并在全新资料上复算，且固化旧凭单复验结果
  const sealRequest=reviewRequest({title:"无法兑现原后段",at:45,items:[
    {ticket:"Alpha",trip:"Last",stop:"B",material:{...point,sha256:"0".repeat(64)}}],
    choice:{action:"rebook",ticket:"Alpha",trip:"Next"}});
  const sealed=sealReview(await intake(tapePath,schedule,8192,false),sealRequest,
    await loadReviewContext(latePath,oldReceipt));
  assert.equal(sealed.decision.choice?.ok,true);
  assert.equal(sealed.old?.signature,oldReceipt.signature);
  const checked=verifyReview(await intake(tapePath,schedule,8192,false),sealRequest,
    await loadReviewContext(latePath,oldReceipt),sealed);
  assert.equal(checked.verified,true);

  // 不可兑现的选择（不存在的班次）被拒绝封口
  const badChoice=reviewRequest({title:"乱选",at:45,items:[
    {ticket:"Alpha",trip:"Last",stop:"B",material:{...point,sha256:"0".repeat(64)}}],
    choice:{action:"rebook",ticket:"Alpha",trip:"Front"}});
  const badData=await intake(tapePath,schedule,8192,false);
  const badCtx=await loadReviewContext(latePath);
  assert.throws(()=>sealReview(badData,badChoice,badCtx),{code:"review_choice"});
}));

test("复核台 CLI 贯通 review / seal-review / verify-review / remedy",()=>folder(async dir=>{
  const timetablePath=await put(dir,"timetable.json",JSON.stringify(times()));
  const tapePath=await put(dir,"tape.tsv",fixtureTape());
  const late=fixtureLate();
  const latePath=await put(dir,"late.tsv",late);
  const {point}=await boardPoint(late,"Alpha","River");
  const schedule=model();
  const oldReceipt=publish(await intake(tapePath,schedule,8192,false),fixtureFilter);
  const oldPath=await put(dir,"old.json",JSON.stringify(oldReceipt));
  const requestPath=await put(dir,"review.json",JSON.stringify({
    title:"CLI 复核",at:48,
    items:[{ticket:"Alpha",trip:"River",stop:"Dock",material:point}],choice:null}));
  const common=["--timetable",timetablePath,"--input",tapePath];

  const reviewed=JSON.parse((await runExec(process.execPath,[cliPath,"review",...common,
    "--request",requestPath,"--late",latePath,"--old",oldPath],{cwd:repoRoot})).stdout);
  assert.equal(reviewed.complete,true);
  assert.equal(reviewed.items[0].status,"backposted");
  assert.equal(reviewed.items[0].boardingAt,26);
  assert.equal(reviewed.items[0].receivedAt,48);
  assert.equal(reviewed.newlySettledFare,170);
  assert.equal(reviewed.old.verified,true);

  const amendmentPath=join(dir,"amendment.json");
  const sealedSummary=JSON.parse((await runExec(process.execPath,[cliPath,"seal-review",...common,
    "--request",requestPath,"--late",latePath,"--old",oldPath,"--output",amendmentPath],{cwd:repoRoot})).stdout);
  assert.equal(sealedSummary.complete,true);
  assert.equal(sealedSummary.newlySettledFare,170);

  const verified=JSON.parse((await runExec(process.execPath,[cliPath,"verify-review",...common,
    "--request",requestPath,"--late",latePath,"--old",oldPath,"--report",amendmentPath],{cwd:repoRoot})).stdout);
  assert.equal(verified.verified,true);
  assert.equal(verified.signature,sealedSummary.signature);

  const oldVerified=JSON.parse((await runExec(process.execPath,[cliPath,"verify",...common,
    "--report",oldPath],{cwd:repoRoot})).stdout);
  assert.equal(oldVerified.verified,true);
  assert.equal(oldVerified.signature,oldReceipt.signature);

  // 样例线路中 Alpha 最后确证在 Hill@20，受理时刻 28 之后没有可达的后续冰场班次
  const remedy=JSON.parse((await runExec(process.execPath,[cliPath,"remedy",...common,
    "--id","Alpha","--at","28"],{cwd:repoRoot})).stdout);
  assert.equal(remedy.ticket,"Alpha");
  assert.equal(remedy.lastStop,"Hill");
  assert.equal(remedy.canNext,false);
  assert.ok(remedy.reasons.includes("no_departure"));

  // 未齐资料封口以复核待办错误退出，且不写出改办依据
  const pendingRequest=await put(dir,"pending.json",JSON.stringify({title:"分段",at:48,
    items:[{ticket:"Alpha",trip:"River",stop:"Dock",material:{...point,sha256:"0".repeat(64)}}],choice:null}));
  await assert.rejects(runExec(process.execPath,[cliPath,"seal-review",...common,
    "--request",pendingRequest,"--late",latePath,"--output",join(dir,"should-not-exist.json")],{cwd:repoRoot}),
    (error:unknown)=>{
      const e=error as {stderr?:string};
      return typeof e.stderr==="string"&&e.stderr.includes("review_pending");
    });
}));

test("复核事实解析拒绝畸形请求",()=>{
  assert.throws(()=>reviewRequest({title:"x",at:48,items:[],choice:null}),{code:"review_items"});
  assert.throws(()=>reviewRequest({title:"x",at:48,choice:null,items:[
    {ticket:"Alpha",trip:"River",stop:"Dock",material:{from:1,to:2,row:1,sha256:"z".repeat(64)}}]}),
    {code:"sha"});
  assert.throws(()=>reviewRequest({title:"x",at:48,items:[
    {ticket:"Alpha",trip:"River",stop:"Dock",material:{from:1,to:2,row:1,sha256:"a".repeat(64)}}],
    choice:{action:"fly"}}),{code:"review_choice"});
  assert.throws(()=>reviewRequest({title:"x",at:48,items:[
    {ticket:"Alpha",trip:"River",stop:"Dock",material:{from:1,to:2,row:1,sha256:"a".repeat(64)}}],
    choice:{action:"rebook",ticket:"Alpha",trip:"Bad Trip"}}),{code:"identifier"});
});

test("收集器只解析封口运营包并保留来源与行坐标",()=>{
  const late=fixtureLate();
  const batches=collectBatches(late);
  assert.equal(batches.length,1);
  assert.equal(batches[0].source,"RiverCar");
  const facts=factsFromBatches(batches);
  const fact=[...facts.values()][0];
  assert.equal(fact.event.kind,"board");
  assert.equal(fact.event.at,26);
  assert.equal(fact.source,"RiverCar");
  assert.equal(fact.point.row,2);
});
