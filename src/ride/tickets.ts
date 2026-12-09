import {type Point,check} from "../stream/table.js";
import {type Issue,type Swipe,type Cancel} from "../stream/bundle.js";
import {type Timetable,type Source} from "../network/timetable.js";
import {type Plan,type Ride,paths} from "../network/paths.js";
import {Loads,type Load} from "./capacity.js";

export type RideState="reserved"|"boarded"|"missed"|"released";
export type Coupon=Ride&{
  state:RideState;
  /** 现场上车/核销时刻（board 行内的 at），始终以发车时刻为上限 */
  usedAt:number|null;
  /** 资料受理时刻：普通核销等于业务时刻；迟到补记时为复核台受理时刻 */
  receivedAt:number|null;
  evidence:Point|null;
  /** 改办后追加的新票段所绑定的改办依据摘要 */
  endorsement?:string;
};
export type Ticket={
  id:string;party:string;origin:string;destination:string;issued:number;deadline:number;
  load:Load;itinerary:Coupon[];price:number;issue:Point;change:Point|null;
  status:"open"|"complete"|"missed"|"cancelled";
};

export function progress(ticket:Ticket){
  return ticket.itinerary.findIndex(item=>item.state==="reserved");
}

export interface LateBoardInput {
  ticket:string; trip:string; stop:string;
  /** 现场上车/核销时刻（迟到 board 行记录的 at） */
  boardingAt:number;
  chairReady:boolean;
  /** 复核台资料受理时刻 */
  receivedAt:number;
  point:Point;
}
export interface LateBoardResult {
  ticket:Ticket;
  index:number;
  coupon:Coupon;
  duplicated:boolean;
  ledger:"reserve-to-used"|"actual"|null;
  addedFare:number;
}

/**
 * 迟到核销的可验证条件：来源权限、票段一致、现场时刻满足出票/换乘/发车
 * 与无障碍要求。这里只做校验不落账，供复核台在整批资料齐备前预检。
 */
export function assertLateBoard(
  ticket:Ticket,coupon:Coupon,index:number,input:LateBoardInput,origin:Source,
  schedule:Timetable,clock:number
){
  const byte=input.point.from;
  check(origin.boarding.includes(input.trip),"onboard_source",byte,"该来源无权核销此班次");
  check(ticket.status!=="cancelled","ticket_closed",byte,"车票已经撤销，不能补记核销");
  check(coupon.segment.trip===input.trip&&coupon.from===input.stop,"coupon",byte,"车次或上车站点与票段不一致");
  check(input.receivedAt>=clock,"review_time",byte,"资料受理时刻早于已接收的业务时刻");
  check(ticket.issued<=input.boardingAt,"boarding_time",byte,"现场上车时刻不能早于出票");
  if(index>0){
    const previous=ticket.itinerary[index-1];
    const wait=schedule.stop(input.stop).minimum+(coupon.transfer?.minutes??0);
    check(previous.state==="boarded"&&previous.arrive+wait<=input.boardingAt,
      "transfer_time",byte,"按现场时刻尚未完成上一段换乘");
  }
  check(input.boardingAt<=coupon.depart,"boarding_time",byte,"现场核销晚于本班实际发车，不能补记为真实乘车");
  check(!ticket.load.chairs||input.chairReady,"chair_unready",byte,"车载未确认可接收无障碍乘客");
  if(coupon.state==="boarded"){
    check(coupon.evidence?.sha256===input.point.sha256,"review_conflict",byte,"该票段已有不同的核销依据");
    return;
  }
  check(coupon.state==="reserved"||coupon.state==="missed"||coupon.state==="released",
    "review_state",byte,"该票段状态不能补记核销");
}

function setLeg(ticket:Ticket,index:number,state:RideState,at:number,point:Point,receivedAt:number|null=at){
  const list=[...ticket.itinerary];
  list[index]={...list[index],state,usedAt:at,receivedAt,evidence:point};
  return list;
}

export class Tickets {
  readonly byId=new Map<string,Ticket>();
  readonly loads:Loads;
  private clock=0;

  /** 已接收业务事件推进到的时刻，供复核台校验受理时刻的先后 */
  get businessClock(){return this.clock;}

  constructor(readonly schedule:Timetable,old?:Tickets) {
    this.loads=old?.loads.clone()??new Loads(id=>schedule.trip(id));
    if(old){
      for(const [id,ticket] of old.byId) this.byId.set(id,ticket);
      this.clock=old.clock;
    }
  }

  private addPlan(event:Issue,plan:Plan){
    const load={places:event.size,chairs:event.chairs};
    for(const ride of plan.rides) this.loads.apply({segment:ride.segment,use:load},"reserve");
    return {id:event.ticket,party:event.party,origin:event.from,destination:event.to,issued:event.request,
      deadline:event.deadline,load,price:plan.fare,issue:event.point,change:null,status:"open",
      itinerary:plan.rides.map(ride=>({...ride,state:"reserved" as RideState,usedAt:null,receivedAt:null,evidence:null}))} satisfies Ticket;
  }

  issue(event:Issue,origin:Source){
    const at=event.point.from;
    check(origin.dispatch,"dispatch",at,"出票必须由调度来源登记");
    check(!this.byId.has(event.ticket),"ticket_exists",at,"该票号已登记");
    check(this.byId.size<20_000,"ticket_limit",at,"同一来件的票号过多");
    this.advance(event.request,event.point);
    const candidates=paths(this.schedule,this.loads,{from:event.from,to:event.to,after:event.request,
      by:event.deadline,load:{places:event.size,chairs:event.chairs}});
    check(candidates.length,"no_route",at,"没有符合时间和席位要求的接驳路线");
    this.byId.set(event.ticket,this.addPlan(event,candidates[0]));
  }

  get(id:string,at=0){
    const value=this.byId.get(id);
    check(value,"ticket_unknown",at,"找不到对应票号");
    return value;
  }

  private drop(ticket:Ticket,first:number,state:"missed"|"cancelled",at:number,point:Point){
    const list=[...ticket.itinerary];
    for(let i=first;i<list.length;i++){
      const ride=list[i];
      if(ride.state!=="reserved") continue;
      this.loads.apply({segment:ride.segment,use:ticket.load},"release");
      list[i]={...ride,state:state==="missed"&&i===first?"missed":"released",usedAt:at,evidence:point};
    }
    this.byId.set(ticket.id,{...ticket,itinerary:list,status:state,change:point});
  }

  private advance(now:number,point:Point){
    check(now>=this.clock,"event_time",point.from,"接驳事件时刻倒退");
    this.clock=now;
    for(const ticket of this.byId.values()){
      if(ticket.status!=="open") continue;
      const first=progress(ticket);
      if(first>=0&&ticket.itinerary[first].depart<now) this.drop(ticket,first,"missed",now,point);
    }
  }

  cancel(event:Cancel,origin:Source){
    check(origin.dispatch,"dispatch",event.point.from,"调度来源才可撤销车票");
    this.advance(event.at,event.point);
    const ticket=this.get(event.ticket,event.point.from);
    check(ticket.status==="open","ticket_closed",event.point.from,"车票已经结束办理");
    this.drop(ticket,progress(ticket),"cancelled",event.at,event.point);
  }

  board(event:Swipe,origin:Source){
    const byte=event.point.from;
    check(origin.boarding.includes(event.trip),"onboard_source",byte,"该来源无权核销此班次");
    this.advance(event.at,event.point);
    const ticket=this.get(event.ticket,byte);
    check(ticket.status==="open","ticket_closed",byte,"车票已经结束办理");
    const current=progress(ticket);
    const coupon=ticket.itinerary[current];
    check(coupon&&coupon.segment.trip===event.trip&&coupon.from===event.stop,"coupon",byte,"车次或上车站点与票段不一致");
    if(current>0){
      const previous=ticket.itinerary[current-1];
      const wait=this.schedule.stop(event.stop).minimum+(coupon.transfer?.minutes??0);
      check(previous.state==="boarded"&&previous.arrive+wait<=event.at,"transfer_time",byte,"当前乘客尚未完成上一段换乘");
    }else{
      check(ticket.issued<=event.at,"boarding_time",byte,"上车不能早于出票");
    }
    check(event.at<=coupon.depart,"boarding_time",byte,"核销晚于本班发车");
    check(!ticket.load.chairs||event.chairReady,"chair_unready",byte,"车载未确认可接收无障碍乘客");
    this.loads.apply({segment:coupon.segment,use:ticket.load},"board");
    const itinerary=setLeg(ticket,current,"boarded",event.at,event.point);
    const complete=itinerary.every(ride=>ride.state==="boarded");
    this.byId.set(ticket.id,{...ticket,itinerary,status:complete?"complete":"open",change:event.point});
  }

  reviewBoard(input:LateBoardInput,origin:Source):LateBoardResult{
    const byte=input.point.from;
    const ticket=this.get(input.ticket,byte);
    const index=ticket.itinerary.findIndex(c=>c.segment.trip===input.trip&&c.from===input.stop);
    const coupon=index>=0?ticket.itinerary[index]:undefined;
    check(coupon,"coupon",byte,"车次或上车站点与票段不一致");
    assertLateBoard(ticket,coupon,index,input,origin,this.schedule,this.clock);
    if(coupon.state==="boarded"){
      return {ticket,index,coupon,duplicated:true,ledger:null,addedFare:0};
    }
    const ledger:LateBoardResult["ledger"]=coupon.state==="reserved"?"reserve-to-used":"actual";
    if(coupon.state==="reserved"){
      this.loads.apply({segment:coupon.segment,use:ticket.load},"board");
    }else{
      this.loads.recordActual({segment:coupon.segment,use:ticket.load});
    }
    const itinerary=setLeg(ticket,index,"boarded",input.boardingAt,input.point,input.receivedAt);
    const complete=itinerary.every(ride=>ride.state==="boarded");
    const updated:Ticket={...ticket,itinerary,status:complete?"complete":"open",change:input.point};
    this.byId.set(ticket.id,updated);
    return {ticket:updated,index,coupon:itinerary[index],duplicated:false,ledger,addedFare:coupon.fare};
  }

  /** 迟到核销补记的别名入口，语义同 reviewBoard */
  lateBoard(input:LateBoardInput,origin:Source):LateBoardResult{
    return this.reviewBoard(input,origin);
  }

  /** 复核确认改乘后，按当前真实容量为旧票追加新票段并取得新的承诺 */
  rebookPlan(ticketId:string,plan:Plan,receivedAt:number,ref:string){
    const ticket=this.get(ticketId);
    if(ticket.itinerary.some(c=>c.endorsement===ref)){
      return {ticket,added:[] as Coupon[],reserved:0};
    }
    const itinerary=[...ticket.itinerary];
    const added:Coupon[]=[];
    for(const ride of plan.rides){
      this.loads.apply({segment:ride.segment,use:ticket.load},"reserve");
      const coupon:Coupon={...ride,state:"reserved",usedAt:null,receivedAt,evidence:null,endorsement:ref};
      itinerary.push(coupon);
      added.push(coupon);
    }
    const updated:Ticket={...ticket,itinerary,status:"open"};
    this.byId.set(ticket.id,updated);
    return {ticket:updated,added,reserved:plan.rides.length};
  }

  inspect(now:number){
    check(now>=this.clock,"event_time",0,"查询时间早于已接收的最后事件");
    return [...this.byId.values()].map(ticket=>{
      const index=progress(ticket);
      return {id:ticket.id,status:ticket.status,party:ticket.party,
        next:index<0?null:ticket.itinerary[index].segment.trip,
        noShow:ticket.status==="open"&&index>=0&&ticket.itinerary[index].depart<now};
    });
  }
}
