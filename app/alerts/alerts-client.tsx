"use client";
import {useCallback,useEffect,useMemo,useState} from "react";
import {useAuth} from "../auth-provider";
import {supabase} from "../supabase";

type Mode="ota"|"yield";type SuggestedRate={planCode:string;planName:string;currency:string;rate:number;soldFrom:number;soldTo:number};
type Alert={id:string;hotel_code:string;stay_date:string;alert_type:"RATE_UPDATE"|"OTA_CLOSURE"|"OTA_REOPEN"|"OCCUPANCY";threshold:number|null;total_rooms:number;rooms_sold:number;available_rooms:number;occupancy_percent:number;previous_rooms_sold:number|null;rooms_change:number|null;previous_available_rooms:number|null;previous_occupancy_percent:number|null;suggested_rates:SuggestedRate[]|null;action:string;payload?:{trigger?:string;previous?:{total_rooms?:number}}|null;status:"PENDING"|"STARTED"|"COMPLETED"|"DISMISSED"|"WITHDRAWN";created_at:string;updated_at:string};
const HOTELS:Record<string,string>={GTL:"Grand Tamarind Lake",LTL:"Lavendish Tamarind Lifestyle",LWS:"Lavendish Wild Safari",LOH:"Lavendish Okrin Hotel",LLG:"Lavendish Lake Giritale",LBR:"Lavendish Beach Resort",LWW:"Lavendish Wild Wilpattu",MLR:"Miridiya Lake Resort",LCR:"Lavendish Country Resort",LHK:"Lavendish Hills Kandy"};
const STATUS_LABELS:Record<string,string>={PENDING:"New",STARTED:"Following",COMPLETED:"Done",DISMISSED:"Dismissed",WITHDRAWN:"Withdrawn"};
const TYPE_LABELS:Record<string,string>={RATE_UPDATE:"Rate change",OTA_CLOSURE:"Close OTAs",OTA_REOPEN:"Reopen OTAs",OCCUPANCY:"Adjust inventory"};
const dateLabel=(value:string)=>new Intl.DateTimeFormat("en-GB",{day:"numeric",month:"short",year:"numeric"}).format(new Date(`${value}T00:00:00`));

function isUrgentOtaAlert(alert: Alert) {
  return (alert.status === "PENDING" || alert.status === "STARTED") &&
    (alert.alert_type === "OTA_CLOSURE" || alert.alert_type === "OTA_REOPEN");
}

function otaAlertBadge(alert: Alert) {
  if (alert.alert_type === "OTA_CLOSURE") return { label: "Sold out", color: "#B42318" };
  if (alert.alert_type === "OTA_REOPEN") return { label: "Rooms available again", color: "#087E73" };
  if (alert.payload?.trigger === "ONE_ROOM_LEFT") return { label: "1 room left", color: "#9A6700" };

  const threshold = alert.threshold;
  const previousSold = alert.previous_rooms_sold;
  if (alert.payload?.trigger === "OCCUPANCY_THRESHOLD" && threshold !== null && previousSold !== null) {
    const previousTotal = alert.payload.previous?.total_rooms ?? alert.total_rooms;
    const wentUp = previousSold * 100 < threshold * previousTotal;
    if (!wentUp) return { label: `↓ Fell below ${threshold}%`, color: "#47647D" };
    if (threshold === 90) return { label: "Nearly sold out", color: "#9A6700" };
    return { label: `↑ Reached ${threshold}%`, color: "#70468B" };
  }

  return { label: "Adjust inventory", color: "#47647D" };
}

export default function AlertsClient({mode}:{mode:Mode}){const {access,session}=useAuth();const isMaster=access?.role==="MASTER_ADMIN";const [alerts,setAlerts]=useState<Alert[]>([]),[loading,setLoading]=useState(true),[checking,setChecking]=useState(false),[notice,setNotice]=useState(""),[doneBanner,setDoneBanner]=useState<{message:string}|null>(null),[hotel,setHotel]=useState("ALL"),[status,setStatus]=useState("OPEN"),[updating,setUpdating]=useState("");
 useEffect(() => {
   if (!doneBanner) return;
   const timer = window.setTimeout(() => setDoneBanner(null), 3500);
   return () => window.clearTimeout(timer);
 }, [doneBanner]);
 const [manualCopy,setManualCopy]=useState<{id:string;message:string}|null>(null);
 const load=useCallback(async()=>{setLoading(true);const {data,error}=await supabase.from("yield_alerts").select("id,hotel_code,stay_date,alert_type,threshold,total_rooms,rooms_sold,available_rooms,occupancy_percent,previous_rooms_sold,rooms_change,previous_available_rooms,previous_occupancy_percent,suggested_rates,action,payload,status,created_at,updated_at").order("updated_at",{ascending:false}).limit(500);if(error)setNotice(error.message);else setAlerts((data??[]) as Alert[]);setLoading(false)},[]);
 useEffect(()=>{if(!session)return;void load();const timer=window.setInterval(()=>void load(),60000);return()=>window.clearInterval(timer)},[load,session]);
 const accessibleCodes=useMemo(()=>access?.hotel_codes.includes("ALL")?Object.keys(HOTELS):Object.keys(HOTELS).filter(code=>access?.hotel_codes.includes(code)),[access]);
 const pageAlerts=useMemo(()=>alerts.filter(alert=>mode==="yield"?alert.alert_type==="RATE_UPDATE":["OCCUPANCY","OTA_CLOSURE","OTA_REOPEN"].includes(alert.alert_type)),[alerts,mode]);
 const today = new Intl.DateTimeFormat("sv-SE", {timeZone:"Asia/Colombo",year:"numeric",month:"2-digit",day:"2-digit"}).format(new Date());
 const hotelAlerts = pageAlerts.filter(alert => hotel === "ALL" || alert.hotel_code === hotel);
 const pastAlerts = mode === "ota" ? hotelAlerts.filter(alert => alert.stay_date < today) : [];
 const activeAlerts = mode === "ota" ? hotelAlerts.filter(alert => alert.stay_date >= today) : hotelAlerts;
 const filtered = status === "PAST" ? pastAlerts : activeAlerts.filter(alert => {
   if (status === "ALL") return true;
   if (status === "URGENT") return isUrgentOtaAlert(alert);
   if (status === "OPEN") return alert.status === "PENDING" || alert.status === "STARTED";
   return alert.status === status;
 });
 const counts = {
   open: activeAlerts.filter(a => a.status === "PENDING" || a.status === "STARTED").length,
   new: activeAlerts.filter(a => a.status === "PENDING").length,
   following: activeAlerts.filter(a => a.status === "STARTED").length,
   actioned: activeAlerts.filter(a => a.status === "COMPLETED").length,
   urgent: activeAlerts.filter(isUrgentOtaAlert).length,
 };
 async function updateStatus(id:string,next:Alert["status"]){if(!session)return;setUpdating(id);setNotice("");try{const response=await fetch(`/api/alerts/${id}`,{method:"PATCH",headers:{"Content-Type":"application/json",Authorization:`Bearer ${session.access_token}`},body:JSON.stringify({status:next})}),result=await response.json();if(!response.ok)throw new Error(result.error??"Could not update alert");setAlerts(current=>current.map(alert=>alert.id===id?{...alert,status:next,updated_at:new Date().toISOString()}:alert));if(next==="COMPLETED"){setDoneBanner({message:mode==="ota"?"OTA action completed":"Yield recommendation completed"})}}catch(error){setNotice(error instanceof Error?error.message:"Could not update alert")}finally{setUpdating("")}}
 async function runMonitor(){if(!session)return;setChecking(true);setNotice("");try{const response=await fetch("/api/yield/check",{method:"POST",cache:"no-store",headers:{Authorization:`Bearer ${session.access_token}`}}),result=await response.json();if(!response.ok||!result.success)throw new Error(result.error??"Occupancy monitor failed");setNotice(`${result.hotels??0} hotels checked · ${result.checkedDates??0} stay dates · ${result.createdAlerts??0} new actions${result.failures?.length?` · ${result.failures.length} read issues`:""}`);await load()}catch(error){setNotice(error instanceof Error?error.message:"Occupancy monitor failed")}finally{setChecking(false)}}
 async function copyWhatsAppMessage(alert: Alert) {
   const message = alert.alert_type === "OTA_REOPEN"
     ? `Dear Team,\nOur occupancy records show rooms available again for the night of ${dateLabel(alert.stay_date)}. Could you please confirm how many rooms we should reopen for online sales?\nThank you.`
     : `Dear Team,\nOur occupancy records show that we’re fully booked for the night of ${dateLabel(alert.stay_date)}. Could you please confirm if we should close online sales for this date? If any rooms are still available, kindly let us know how many.\nThank you.`;
   try {
     await navigator.clipboard.writeText(message);
     setManualCopy(null);
     setDoneBanner({message:"WhatsApp message copied."});
   } catch {
     setManualCopy({id:alert.id,message});
   }
 }

 function decision(alert:Alert){if(mode==="yield"){const rate=alert.suggested_rates?.[0];return rate?`Change ${rate.planName} to ${rate.currency} ${Number(rate.rate).toLocaleString()}`:"Rate formula required"}if(alert.alert_type==="OTA_CLOSURE")return "Close online channels";if(alert.alert_type==="OTA_REOPEN")return `Reopen up to ${alert.available_rooms} rooms`;return `Review inventory · ${alert.available_rooms} rooms available`}
 if(!session||!access)return <div className="ops-gate"><span>NK</span><b>Checking secure access…</b></div>;
 return <section className={`ops-workspace ${mode}`}>{mode==="ota"&&<style>{`.ota-alert-light{display:inline-block;flex:none;margin-inline-end:7px;vertical-align:-2px}.ota-alert-light.pulsing{animation:ota-alert-pulse 1.8s ease-in-out infinite}@keyframes ota-alert-pulse{50%{opacity:.55}}@media(prefers-reduced-motion:reduce){.ota-alert-light.pulsing{animation:none}}`}</style>}{doneBanner&&<div className="ops-done-banner" role="status" aria-live="polite"><span>✓</span><div><b>Done</b><small>{doneBanner.message}</small></div></div>}<header className="ops-command"><div><span>{mode==="ota"?"CHANNEL ACTIONS":"RATE RECOMMENDATIONS"}</span><p>{mode==="ota"?"Inventory decisions created from live rooms-sold and availability movements.":"Formula-based rate decisions created when occupancy moves into a new band."}</p></div><div className="ops-command-actions"><label><span>Hotel</span><select value={hotel} onChange={e=>setHotel(e.target.value)}><option value="ALL">All hotels</option>{accessibleCodes.map(code=><option value={code} key={code}>{HOTELS[code]}</option>)}</select></label><button onClick={()=>void runMonitor()} disabled={checking||loading}>{checking?"Checking…":"Run monitor"}</button></div></header><div className="ops-summary"><button className={status==="OPEN"?"active":""} onClick={()=>setStatus("OPEN")}><span>Open</span><b>{counts.open}</b></button><button className={status==="PENDING"?"active":""} onClick={()=>setStatus("PENDING")}><span>New</span><b>{counts.new}</b></button><button className={status==="STARTED"?"active":""} onClick={()=>setStatus("STARTED")}><span>Following</span><b>{counts.following}</b></button><button className={status==="COMPLETED"?"active":""} onClick={()=>setStatus("COMPLETED")}><span>Done</span><b>{counts.actioned}</b></button>{mode==="ota"&&<button type="button" className={status==="URGENT"?"urgent active":"urgent"} aria-pressed={status==="URGENT"} onClick={()=>setStatus("URGENT")}><span>Urgent</span><b>{counts.urgent}</b></button>}<button className={status==="ALL"?"active":""} onClick={()=>setStatus("ALL")}><span>All</span></button>{mode==="ota"&&<button type="button" className={status==="PAST"?"active":""} aria-pressed={status==="PAST"} onClick={()=>setStatus("PAST")}><span>Past</span><b>{pastAlerts.length}</b></button>}</div>{notice&&<div className="ops-notice">{notice}</div>}<div className="ops-list">{filtered.map(alert=>{const change=Number(alert.rooms_change??0),rate=alert.suggested_rates?.[0],activityAt=alert.updated_at||alert.created_at;const badge=mode==="ota"?otaAlertBadge(alert):null;return <article className={`ops-alert ${alert.alert_type.toLowerCase()} ${alert.status.toLowerCase()}`} key={alert.id} style={badge?{borderInlineStart:"3px solid "+badge.color}:undefined}><header><div className="ops-hotel"><span>{alert.hotel_code}</span><div><b>{HOTELS[alert.hotel_code]??alert.hotel_code}</b><small>{dateLabel(alert.stay_date)}</small></div></div><div className="ops-tags"><span className="type" style={badge?{color:badge.color,backgroundColor:"#FFFFFF",borderColor:badge.color+"55"}:undefined}>{mode==="ota"&&(alert.alert_type==="OTA_CLOSURE"||alert.alert_type==="OTA_REOPEN")&&<svg aria-hidden="true" className={`ota-alert-light ${status!=="PAST"&&["PENDING","STARTED"].includes(alert.status)?"pulsing":""}`} width="14" height="14" viewBox="0 0 14 14"><circle cx="7" cy="7" r="6" fill={alert.alert_type==="OTA_CLOSURE"?"#B42318":"#15803D"}/></svg>}{badge?.label??TYPE_LABELS[alert.alert_type]}</span><span className="status">{STATUS_LABELS[alert.status]}</span></div></header><div className="ops-alert-body"><section className="ops-decision"><small>{mode==="ota"?"RECOMMENDED OTA ACTION":"SUGGESTED RATE ACTION"}</small><h3>{decision(alert)}</h3>{mode==="yield"&&rate&&<p>{rate.planCode} · Formula band {rate.soldFrom}–{rate.soldTo} rooms sold</p>}{mode==="ota"&&<p>{alert.alert_type==="OTA_CLOSURE"?"No rooms remain for this stay date.":alert.alert_type==="OTA_REOPEN"?"Availability returned after the previous sold-out position.":`${Math.abs(change)} room${Math.abs(change)===1?"":"s"} ${change>=0?"added to":"removed from"} rooms sold since the last check.`}</p>}</section><dl className="ops-metrics"><div><dt>Sold</dt><dd>{alert.rooms_sold}<small>/{alert.total_rooms}</small></dd></div><div><dt>Change</dt><dd className={change>=0?"up":"down"}>{change>0?"+":""}{change}</dd></div><div><dt>Available</dt><dd>{alert.available_rooms}</dd></div><div><dt>Occupancy</dt><dd>{Math.round(Number(alert.occupancy_percent))}%</dd></div></dl></div>{mode==="yield"&&(alert.suggested_rates?.length??0)>1&&<div className="ops-rate-options">{alert.suggested_rates?.map(item=><span key={item.planCode}><small>{item.planName}</small><b>{item.currency} {Number(item.rate).toLocaleString()}</b></span>)}</div>}<footer><small>Latest activity {new Intl.DateTimeFormat("en-GB",{day:"numeric",month:"short",hour:"2-digit",minute:"2-digit"}).format(new Date(activityAt))}</small><div>{mode==="ota"&&(alert.alert_type==="OTA_CLOSURE"||alert.alert_type==="OTA_REOPEN")&&<button type="button" title="Copy WhatsApp message" aria-label="Copy WhatsApp message" onClick={()=>void copyWhatsAppMessage(alert)}><svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" style={{display:"block"}}><rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/></svg></button>}{alert.status!=="COMPLETED"&&<button className="primary done-action" disabled={updating===alert.id} onClick={()=>void updateStatus(alert.id,"COMPLETED")}>{updating===alert.id?"Saving…":"✓ Done"}</button>}</div></footer>{manualCopy?.id===alert.id&&<textarea aria-label="WhatsApp message to copy manually" readOnly rows={5} value={manualCopy.message} onFocus={event=>event.currentTarget.select()}/>}</article>})}{!loading&&!filtered.length&&<div className="ops-empty"><span>✓</span><b>No actions in this view</b><p>The latest monitor has no matching items.</p></div>}{loading&&<div className="ops-empty"><b>Loading occupancy actions…</b></div>}</div></section>}
