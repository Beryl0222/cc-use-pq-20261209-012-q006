import {check,digest,maxFile,ManifestError,type Point} from "../stream/table.js";
import {code,int,list,name,order,shape,sha} from "../stream/values.js";
import {TableReader} from "../stream/table.js";
import {Bundles,type Batch,type Swipe} from "../stream/bundle.js";
import {openRead,unchanged,type Intake} from "./intake.js";
import {type Ticket} from "../ride/tickets.js";
import {type LateBoardInput} from "../ride/tickets.js";
import {assertLateBoard} from "../ride/tickets.js";
import {type Leg,type Load} from "../ride/capacity.js";
import {paths,type Plan} from "../network/paths.js";
import {minuteLimit,type Source} from "../network/timetable.js";
import {verify} from "./certificates.js";
import {accounts} from "./service.js";

/**
 * 复核台：处理出入口同步中晚于实际发车才上传的核销资料。
 *
 * 两条时间轴始终分开：
 * - boardingAt / coupon.usedAt：board 行内的现场上车（核销）时刻；
 * - receivedAt / coupon.receivedAt：复核台受理该来件的业务时刻（请求中的 at）。
 *
 * 迟到资料只有在物理范围、封口摘要、来源权限与现场时刻全部可验证时才整批
 * 补记；任一资料分段不完整都会原样保留既有结算，绝不先把未重新取得承诺的
 * 后段标成有效。补记真实乘车只结算一次，重复来件不再计费。
 */

export interface ReviewMaterialRef {
  from:number;to:number;row:number;sha256:string;
}
export interface ReviewItemRequest {
  ticket:string;trip:string;stop:string;material:ReviewMaterialRef;
}
export type ReviewChoice =
  | {action:"settle"}
  | {action:"wait"}
  | {action:"rebook";ticket:string;trip:string};
export interface ReviewRequest {
  title:string;
  /** 资料受理时刻（复核台当前业务分钟） */
  at:number;
  items:ReviewItemRequest[];
  choice:ReviewChoice|null;
}

export function reviewRequest(raw:unknown):ReviewRequest{
  const v=shape(raw,["title","at","items","choice"]);
  const title=name(v.title);
  const at=int(v.at,0,minuteLimit);
  const items=list(v.items,200).map(value=>{
    const row=shape(value,["ticket","trip","stop","material"]);
    const m=shape(row.material,["from","to","row","sha256"]);
    const from=int(m.from,0,maxFile);
    const to=int(m.to,from+1,maxFile);
    return {
      ticket:code(row.ticket),trip:code(row.trip),stop:code(row.stop),
      material:{from,to,row:int(m.row,1,24*1024*1024),sha256:sha(m.sha256)}
    };
  });
  check(items.length,"review_items",0,"复核请求至少包含一条迟到核销资料");
  const digests=new Set<string>();
  for(const item of items){
    check(!digests.has(item.material.sha256),"review_duplicate_item",item.material.from,
      "同一来件在复核请求中重复列出");
    digests.add(item.material.sha256);
  }
  let choice:ReviewChoice|null=null;
  if(v.choice!==null){
    const c=v.choice;
    check(c!==null&&typeof c==="object"&&!Array.isArray(c),"review_choice",0,"后续选择格式无效");
    const action=code((c as Record<string,unknown>).action);
    if(action==="rebook"){
      const picked=shape(c,["action","ticket","trip"]);
      choice={action,ticket:code(picked.ticket),trip:code(picked.trip)};
    }else{
      check(action==="settle"||action==="wait","review_choice",0,"后续选择只能是结算、等待补料或改乘");
      shape(c,["action"]);
      choice={action};
    }
  }
  return {title,at,items,choice};
}

export interface MaterialFact {
  point:Point;
  event:Swipe;
  source:string;
  bundleId:string;
  sequence:number;
}

export async function readTapeBytes(path:string):Promise<Buffer>{
  const file=await openRead(path);
  try{
    const before=await file.stat();
    check(before.isFile()&&before.size<=maxFile,"tape_size",0,"迟到资料须为容量受限的普通文件");
    const contents=Buffer.alloc(before.size+1);
    let used=0;
    while(used<contents.length){
      const {bytesRead}=await file.read(contents,used,contents.length-used,used);
      if(!bytesRead) break;
      used+=bytesRead;
    }
    check(unchanged(before,await file.stat(),used),"tape_changed",0,"迟到资料读取期间发生变化");
    return Buffer.from(contents.subarray(0,used));
  }finally{
    await file.close();
  }
}

/** 只做词法/封口解析，不经过严格业务时钟：迟到 board 在此阶段仍可被复核台读取 */
export function collectBatches(bytes:Buffer):Batch[]{
  const reader=new TableReader();
  const batches:Batch[]=[];
  const groups=new Bundles(batch=>batches.push(batch));
  reader.push(bytes,row=>groups.row(row));
  reader.finish();
  groups.finish(reader.offset);
  return batches;
}

export function factsFromBatches(batches:readonly Batch[]):Map<number,MaterialFact>{
  const facts=new Map<number,MaterialFact>();
  for(const batch of batches){
    for(const event of batch.records){
      if(event.kind!=="board") continue;
      facts.set(event.point.from,{point:event.point,event,source:batch.source,
        bundleId:batch.id,sequence:batch.sequence});
    }
  }
  return facts;
}

export interface ReviewContext {
  facts:Map<number,MaterialFact>;
  /** 迟到来件原文件字节；提供时按物理范围复算行摘要 */
  bytes?:Buffer;
  /** 旧核账凭单（publish 产物），提供时在改办依据中同时固化其复验结果 */
  oldReport?:unknown;
}

export type ItemStatus="backposted"|"duplicate"|"pending"|"rejected"|"unverified";
export interface ItemDecision {
  ticket:string;
  trip:string;
  stop:string;
  status:ItemStatus;
  /** 现场上车时刻 */
  boardingAt:number|null;
  /** 资料受理时刻 */
  receivedAt:number;
  source:string|null;
  evidence:Point|null;
  code:string|null;
  message:string|null;
  /** 本次新补记、新计入结算的该票段费用 */
  addedFare:number;
}

export interface IntervalCommitment {
  from:string;to:string;
  reserved:Load;used:Load;room:Load;
}
export interface OtherCommitment {
  ticket:string;party:string;places:number;chairs:number;state:string;from:string;to:string;
}
export interface SegmentCommitment {
  trip:string;first:number;last:number;
  intervals:IntervalCommitment[];
  others:OtherCommitment[];
  /** 原后段是否已被其他票重新承诺或实际占用 */
  recommitted:boolean;
}
export interface RemedyOption {
  ref:string;
  trip:string;
  from:string;to:string;depart:number;arrive:number;fare:number;
  required:Load;
  room:Load;
  reachable:boolean;
  feasible:boolean;
  reasons:string[];
  rides:{trip:string;from:string;to:string;depart:number;arrive:number;fare:number}[];
  plan:Plan;
}
export interface Continuation {
  ticket:string;
  lastStop:string;
  lastAt:number;
  destination:string;
  deadline:number;
  originals:SegmentCommitment[];
  options:RemedyOption[];
  canNext:boolean;
  reasons:string[];
}
export interface ChoiceResult {
  action:ReviewChoice["action"];
  ok:boolean;
  code:string|null;
  message:string|null;
  ref:string|null;
  added:{trip:string;from:string;to:string;depart:number;arrive:number}[];
}
export interface ReviewDecision {
  title:string;
  at:number;
  complete:boolean;
  items:ItemDecision[];
  affected:string[];
  settlement:ReturnType<typeof accounts>;
  totalFare:number;
  newlySettledFare:number;
  continuation:Record<string,Continuation>;
  choice:ChoiceResult|null;
  old:{signature:string;tickets:number;verified:true}|null;
  fault:Intake["fault"];
}

function loadOf(ticket:Ticket):Load{return {places:ticket.load.places,chairs:ticket.load.chairs};}

function commitmentFor(data:Intake,ticket:Ticket,index:number):SegmentCommitment{
  const desk=data.desk;
  const coupon=ticket.itinerary[index];
  const leg=coupon.segment;
  const trip=desk.schedule.trip(leg.trip);
  const report=desk.tickets.loads.report(trip);
  const intervals:IntervalCommitment[]=[];
  for(let i=leg.first;i<leg.last;i++){
    const row=report[i];
    intervals.push({from:row.from,to:row.to,reserved:{...row.reserved},used:{...row.used},room:{...row.room}});
  }
  const others:OtherCommitment[]=[];
  for(const other of desk.tickets.byId.values()){
    if(other.id===ticket.id) continue;
    for(const c of other.itinerary){
      if(c.segment.trip!==leg.trip) continue;
      if(c.segment.last<=leg.first||c.segment.first>=leg.last) continue;
      others.push({ticket:other.id,party:other.party,places:other.load.places,chairs:other.load.chairs,
        state:c.state,from:c.from,to:c.to});
    }
  }
  others.sort((a,b)=>order(a.ticket,b.ticket)||order(a.from,b.from));
  return {trip:leg.trip,first:leg.first,last:leg.last,intervals,others,recommitted:others.length>0};
}

function diagnose(data:Intake,lastStop:string,ticket:Ticket,at:number):string[]{
  const schedule=data.desk.schedule;
  const stop=schedule.stop(lastStop);
  const earliest=Math.max(at,ticket.issued)+stop.minimum;
  const departures=schedule.next(lastStop,earliest).filter(d=>d.trip.calls[d.index].depart<ticket.deadline);
  const reasons:string[]=[];
  if(!departures.length){
    const later=schedule.next(lastStop,earliest);
    if(later.length) reasons.push("beyond_deadline");
    else reasons.push("no_departure");
    return reasons;
  }
  let capacity=false;
  let chair=false;
  for(const {trip,index} of departures){
    const leg:Leg={trip:trip.id,first:index,last:index+1};
    if(data.desk.tickets.loads.fits(leg,loadOf(ticket))){capacity=true;break;}
    if(ticket.load.chairs&&!stop.stepFree) chair=true;
  }
  if(!capacity) reasons.push("no_capacity");
  if(ticket.load.chairs&&!stop.stepFree) reasons.push("chair_unavailable");
  return reasons;
}

function optionFromPlan(data:Intake,ticket:Ticket,plan:Plan):RemedyOption{
  const schedule=data.desk.schedule;
  let room:Load={places:Number.MAX_SAFE_INTEGER,chairs:Number.MAX_SAFE_INTEGER};
  for(const ride of plan.rides){
    const current=data.desk.tickets.loads.room(ride.segment);
    room={places:Math.min(room.places,current.places),chairs:Math.min(room.chairs,current.chairs)};
  }
  const required=loadOf(ticket);
  const feasible=required.places<=room.places&&required.chairs<=room.chairs;
  const first=plan.rides[0];
  const ref=digest(JSON.stringify(plan.rides.map(r=>[r.segment.trip,r.segment.first,r.segment.last])));
  return {
    ref,trip:first.segment.trip,from:first.from,to:first.to,depart:first.depart,arrive:first.arrive,
    fare:plan.fare,required,room,reachable:true,feasible,reasons:feasible?[]:["no_capacity"],
    rides:plan.rides.map(r=>({trip:r.segment.trip,from:r.from,to:r.to,depart:r.depart,arrive:r.arrive,fare:r.fare})),
    plan
  };
}

export function remedyFor(data:Intake,ticketId:string,at:number):Continuation{
  const ticket=data.desk.tickets.get(ticketId);
  const indices=ticket.itinerary.map((c,i)=>c.state==="boarded"?-1:i).filter(i=>i>=0);
  return assessContinuation(data,ticket,at,indices);
}

function assessContinuation(data:Intake,ticket:Ticket,at:number,reviewedIndices:number[]):Continuation{
  const boarded=ticket.itinerary.filter(c=>c.state==="boarded");
  const last=boarded.at(-1)??null;
  const lastStop=last?last.to:ticket.origin;
  const lastAt=last?last.arrive:ticket.issued;
  const originals=reviewedIndices.map(i=>commitmentFor(data,ticket,i));
  const reasons:string[]=[];
  let options:RemedyOption[]=[];
  if(lastStop===ticket.destination){
    reasons.push("already_arrived");
  }else{
    const after=Math.max(at,lastAt);
    let plans:Plan[]=[];
    try{
      plans=paths(data.desk.schedule,data.desk.tickets.loads,{from:lastStop,to:ticket.destination,after,
        by:ticket.deadline,load:loadOf(ticket)},5);
    }catch(error){
      if(error instanceof ManifestError) reasons.push(error.code);
      else throw error;
    }
    options=plans.map(plan=>optionFromPlan(data,ticket,plan));
    if(!options.length) reasons.push(...diagnose(data,lastStop,ticket,at));
  }
  return {ticket:ticket.id,lastStop,lastAt,destination:ticket.destination,deadline:ticket.deadline,
    originals,options,canNext:options.some(o=>o.feasible),reasons};
}

interface Precheck {
  item:ReviewItemRequest;
  fact:MaterialFact;
  input:LateBoardInput;
  origin:Source;
  ticket:Ticket;
  couponIndex:number;
}

function verifyOld(data:Intake,oldReport:unknown):ReviewDecision["old"]{
  if(oldReport===undefined) return null;
  const result=verify(data,oldReport);
  return {signature:result.signature,tickets:result.tickets,verified:true};
}

/**
 * 执行复核。资料全部可验证时才落账（整批原子）；否则返回 incomplete 决策且
 * 不触碰 desk，原结算与既有记录保持不变。
 */
export function review(data:Intake,request:ReviewRequest,ctx:ReviewContext):ReviewDecision{
  const desk=data.desk;
  const old=verifyOld(data,ctx.oldReport);
  const itemDecisions:ItemDecision[]=[];
  const prechecks:Precheck[]=[];
  const targetKeys=new Set<string>();

  for(const item of request.items){
    const base:ItemDecision={ticket:item.ticket,trip:item.trip,stop:item.stop,status:"unverified",
      boardingAt:null,receivedAt:request.at,source:null,evidence:null,code:null,message:null,addedFare:0};
    const fact=ctx.facts.get(item.material.from);
    if(!fact||fact.point.to!==item.material.to||fact.point.row!==item.material.row||
       fact.point.sha256!==item.material.sha256){
      itemDecisions.push({...base,status:"unverified",code:"evidence_unknown",
        message:"复核引用的行坐标或摘要与迟到资料不一致"});
      continue;
    }
    if(ctx.bytes){
      const slice=ctx.bytes.subarray(item.material.from,item.material.to);
      if(digest(slice)!==item.material.sha256){
        itemDecisions.push({...base,status:"unverified",evidence:fact.point,source:fact.source,
          code:"evidence_digest",message:"原资料物理范围摘要发生变化"});
        continue;
      }
    }
    const swipe=fact.event;
    base.source=fact.source;base.evidence=fact.point;base.boardingAt=swipe.at;
    if(swipe.kind!=="board"||swipe.ticket!==item.ticket||swipe.trip!==item.trip||swipe.stop!==item.stop){
      itemDecisions.push({...base,status:"rejected",code:"review_mismatch",
        message:"复核请求声明的票号、车次或站点与资料行不符"});
      continue;
    }
    const targetKey=item.ticket+"/"+item.trip+"/"+item.stop;
    if(targetKeys.has(targetKey)){
      itemDecisions.push({...base,status:"rejected",code:"review_conflict",
        message:"同一票段存在多条不同的迟到核销依据，需先人工核定"});
      continue;
    }
    targetKeys.add(targetKey);
    let origin:Source;
    try{
      origin=desk.schedule.origin(fact.source,item.material.from);
    }catch(error){
      if(error instanceof ManifestError){
        itemDecisions.push({...base,status:"rejected",code:error.code,message:error.message});
        continue;
      }
      throw error;
    }
    const ticket=desk.tickets.byId.get(item.ticket);
    if(!ticket){
      itemDecisions.push({...base,status:"rejected",code:"ticket_unknown",message:"找不到对应票号"});
      continue;
    }
    const couponIndex=ticket.itinerary.findIndex(c=>c.segment.trip===item.trip&&c.from===item.stop);
    const coupon=couponIndex>=0?ticket.itinerary[couponIndex]:undefined;
    if(!coupon){
      itemDecisions.push({...base,status:"rejected",code:"coupon",message:"车次或上车站点与票段不一致"});
      continue;
    }
    const input:LateBoardInput={ticket:item.ticket,trip:item.trip,stop:item.stop,boardingAt:swipe.at,
      chairReady:swipe.chairReady,receivedAt:request.at,point:swipe.point};
    try{
      assertLateBoard(ticket,coupon,couponIndex,input,origin,desk.schedule,desk.tickets.businessClock);
    }catch(error){
      if(error instanceof ManifestError){
        itemDecisions.push({...base,status:"rejected",code:error.code,message:error.message});
        continue;
      }
      throw error;
    }
    prechecks.push({item,fact,input,origin,ticket,couponIndex});
    itemDecisions.push({...base,status:"pending" as ItemStatus,
      code:"review_pending",message:"资料可验证，但同批尚未完整，暂不落账"});
  }

  const complete=itemDecisions.every(d=>d.status==="backposted"||d.status==="duplicate"||d.status==="pending")
    && prechecks.length===request.items.length;

  // 整批预检通过后才落账；逐条补记并保留同一来件的幂等性
  let newlySettledFare=0;
  const appliedIndices=new Map<string,number[]>();
  if(complete){
    for(const pre of prechecks){
      const result=desk.tickets.reviewBoard(pre.input,pre.origin);
      const decision=itemDecisions.find(d=>d.evidence?.from===pre.input.point.from)!;
      if(result.duplicated){
        decision.status="duplicate";
        decision.code=null;decision.message=null;
        decision.addedFare=0;
      }else{
        decision.status="backposted";
        decision.code=null;decision.message=null;
        decision.addedFare=result.addedFare;
        newlySettledFare+=result.addedFare;
      }
      const list=appliedIndices.get(pre.item.ticket)??[];
      list.push(result.index);
      appliedIndices.set(pre.item.ticket,list);
    }
  }

  const affected=[...new Set(request.items.map(i=>i.ticket))];
  const continuation:Record<string,Continuation>={};
  for(const id of affected){
    const ticket=desk.tickets.byId.get(id);
    if(!ticket) continue;
    const applied=appliedIndices.get(id);
    // 已补记的票段用其实引；尚未补记时，按当前所有未结束票段评估原后段承诺
    const indices=applied??ticket.itinerary.map((c,i)=>c.state==="boarded"?-1:i).filter(i=>i>=0);
    continuation[id]=assessContinuation(data,ticket,request.at,indices);
  }

  let choice:ChoiceResult|null=null;
  if(request.choice){
    const picked=request.choice;
    if(picked.action==="settle"||picked.action==="wait"){
      choice={action:picked.action,ok:true,code:null,message:null,ref:null,added:[]};
    }else{
      const assessment=continuation[picked.ticket];
      const option=assessment?.options.find(o=>o.trip===picked.trip);
      if(!assessment){
        choice={action:"rebook",ok:false,code:"ticket_unknown",message:"所选票号不在本次复核范围",ref:null,added:[]};
      }else if(!option){
        choice={action:"rebook",ok:false,code:"remedy_unavailable",
          message:"按当前承诺、到达时刻与容量没有可兑现的下一班",ref:null,added:[]};
      }else if(!option.feasible){
        choice={action:"rebook",ok:false,code:"capacity",message:"下一班当班容量不足",ref:option.ref,added:[]};
      }else{
        const ref=digest(JSON.stringify({title:request.title,at:request.at,choice:picked,plan:option.ref}));
        const result=desk.tickets.rebookPlan(picked.ticket,option.plan,request.at,ref);
        choice={action:"rebook",ok:true,code:null,message:null,ref,
          added:result.added.map(c=>({trip:c.segment.trip,from:c.from,to:c.to,depart:c.depart,arrive:c.arrive}))};
        assessment.options.forEach(o=>{if(o.ref===option.ref) o.feasible=true;});
      }
    }
  }

  const settlement=accounts(data);
  const totalFare=settlement.reduce((sum,row)=>sum+row.fare,0);
  return {title:request.title,at:request.at,complete,items:itemDecisions,affected,
    settlement,totalFare,newlySettledFare,continuation,choice,old,fault:data.fault};
}

/** 语义别名：复核台受理并核定迟到来件 */
export const reviewLate=review;
export const lateReview=review;
export const adjudicateReview=review;
/** 请求解析的别名 */
export const parseReviewRequest=reviewRequest;
export const sealLateReview=sealReview;
export const verifyLateReview=verifyReview;

export interface ReviewSeal {
  version:1;
  kind:"late-review";
  festival:string;
  schedule:string;
  input:{length:number;sha256:string};
  request:ReviewRequest;
  decision:ReviewDecision;
  old:ReviewDecision["old"];
  signature:string;
}

export function sealReview(data:Intake,request:ReviewRequest,ctx:ReviewContext):ReviewSeal{
  const decision=review(data,request,ctx);
  if(!request.choice){
    check(decision.complete,"review_pending",request.at,
      "迟到资料尚未全部验证完整，不能签发改办依据；既有结算保持不变");
  }else if(request.choice.action==="wait"){
    check(decision.complete,"review_pending",request.at,"仍有迟到资料分段未齐，不能签发终局改办依据");
  }else if(request.choice.action==="rebook"){
    check(decision.choice?.ok,"review_choice",request.at,"所选后续班次按重承诺、可达性与容量不可兑现");
  }
  // choice=settle 是终局结算选择：已验证的迟到核销照常补记，未验证部分维持原结算
  const body={version:1 as const,kind:"late-review" as const,festival:data.desk.schedule.festival,
    schedule:data.desk.schedule.hash,input:{length:data.length,sha256:data.sha256},
    request,decision,old:decision.old};
  return {...body,signature:digest(JSON.stringify(body))};
}

export function verifyReview(data:Intake,request:ReviewRequest,ctx:ReviewContext,raw:unknown){
  const expected=sealReview(data,request,ctx);
  const value=shape(raw,["version","kind","festival","schedule","input","request","decision","old","signature"]);
  const input=shape(value.input,["length","sha256"]);
  check(value.version===1&&value.kind==="late-review","review_kind",0,"不是迟到复核改办依据");
  check(int(input.length,0,maxFile)===data.length&&typeof input.sha256==="string"&&input.sha256===data.sha256,
    "review_input",0,"改办依据来自另一份运营资料");
  check(value.schedule===data.desk.schedule.hash,"review_schedule",0,"改办依据来自另一版班车登记");
  check(JSON.stringify(value)===JSON.stringify(expected),"review_integrity",0,
    "复核结论无法按原来件与资料复算");
  return {verified:true,signature:expected.signature,items:expected.decision.items.length,
    newlySettledFare:expected.decision.newlySettledFare};
}

/** 从迟来到件文件装载可复验事实；未提供独立迟到文件时也可对主来件做同样解析 */
export async function loadReviewContext(tapePath:string,oldReport?:unknown):Promise<ReviewContext>{
  const bytes=await readTapeBytes(tapePath);
  return {facts:factsFromBatches(collectBatches(bytes)),bytes,oldReport};
}
