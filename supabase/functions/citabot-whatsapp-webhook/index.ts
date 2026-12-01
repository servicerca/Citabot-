import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { resolveConfiguredOpenAiModel } from "./model-config.ts";
import { buildWhatsAppAssistantPrompt } from "./assistant-policy.ts";
import { buildAvailabilityConversationText, computeAvailabilitySlots, formatAvailabilityReply, parseAvailabilityRequest, parseRequestedLocalDate, zonedLocalDateTimeToUtc } from "./availability.ts";
import { validateWhatsAppWebhookChallenge } from "./webhook-verification.ts";
import { buildOpenAiUsageEvent, parseOpenAiRateCard } from "../_shared/openai-usage.ts";
import { ensureWhatsAppOptOutRecorded, isWhatsAppOptOut } from "./opt-out.ts";
import { isInsideWhatsAppCustomerServiceWindow, parseWhatsAppProviderTimestamp } from "../_shared/whatsapp-compliance.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
const cors={"Access-Control-Allow-Origin":"*","Access-Control-Allow-Headers":"authorization, x-client-info, apikey, content-type, x-hub-signature-256"};
const SUPABASE_URL=Deno.env.get("SUPABASE_URL");const SERVICE_ROLE_KEY=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");const VERIFY_TOKEN=Deno.env.get("WHATSAPP_VERIFY_TOKEN");const APP_SECRET=Deno.env.get("WHATSAPP_APP_SECRET");const ACCESS_TOKEN=Deno.env.get("WHATSAPP_ACCESS_TOKEN");const OPENAI_API_KEY=Deno.env.get("OPENAI_API_KEY");const OPENAI_MODEL=resolveConfiguredOpenAiModel(Deno.env.get("OPENAI_MODEL"));
if(!SUPABASE_URL||!SERVICE_ROLE_KEY)throw new Error("Supabase server configuration is missing");const sb=createClient(SUPABASE_URL,SERVICE_ROLE_KEY);function logBackendFailure(event:string,error:unknown){const candidate=error&&typeof error==="object"&&"code" in error?(error as {code?:unknown}).code:null;const code=typeof candidate==="string"&&/^[A-Z0-9_]{1,20}$/.test(candidate)?candidate:"unknown";console.error(event,JSON.stringify({code}));}
async function ensureCustomerWhatsAppOptOut(businessId:string,customerId:string){
 await ensureWhatsAppOptOutRecorded(businessId,customerId,{
  async getCustomer(businessId,customerId){
   const {data,error}=await sb.from("customers").select("id,whatsapp_opted_out_at").eq("id",customerId).eq("business_id",businessId).maybeSingle();
   if(error)throw error;
   return data?{id:String(data.id),whatsapp_opted_out_at:data.whatsapp_opted_out_at??null}:null;
  },
  async setOptOut(businessId,customerId,optedOutAt){
   const {data,error}=await sb.from("customers").update({whatsapp_opted_out_at:optedOutAt,whatsapp_opt_out_source:"inbound_keyword"}).eq("id",customerId).eq("business_id",businessId).is("whatsapp_opted_out_at",null).select("id").maybeSingle();
   if(error)throw error;
   return Boolean(data?.id);
  }
 });
}
function hex(b:Uint8Array){return Array.from(b).map(x=>x.toString(16).padStart(2,"0")).join("")}function eq(a:string,b:string){if(a.length!==b.length)return false;let d=0;for(let i=0;i<a.length;i++)d|=a.charCodeAt(i)^b.charCodeAt(i);return d===0}
async function verifySignature(raw:string,s:string|null){if(!APP_SECRET||!s?.startsWith("sha256="))return false;const k=await crypto.subtle.importKey("raw",new TextEncoder().encode(APP_SECRET),{name:"HMAC",hash:"SHA-256"},false,["sign"]);const d=await crypto.subtle.sign("HMAC",k,new TextEncoder().encode(raw));return eq(hex(new Uint8Array(d)),s.slice(7))}
async function graphPost(phoneId:string,path:string,payload:unknown){if(!ACCESS_TOKEN)throw new Error("WHATSAPP_ACCESS_TOKEN is missing");const r=await fetch(`https://graph.facebook.com/v26.0/${phoneId}/${path}`,{method:"POST",headers:{Authorization:`Bearer ${ACCESS_TOKEN}`,"Content-Type":"application/json"},body:JSON.stringify(payload)});const data=await r.json().catch(()=>({}));if(!r.ok)throw new Error(`Meta Graph API ${path} failed (${r.status})`);return data}
async function sendWhatsAppText(phoneId:string,to:string,body:string){return graphPost(phoneId,"messages",{messaging_product:"whatsapp",recipient_type:"individual",to,type:"text",text:{preview_url:false,body}})}async function markRead(phoneId:string,messageId:string){try{await graphPost(phoneId,"messages",{messaging_product:"whatsapp",status:"read",message_id:messageId})}catch(e){logBackendFailure("CITABOT_READ_RECEIPT_FAILED",e)}}
function automaticReply(t:string,businessName:string){const n=t.trim().toLowerCase();if(/\b(hola|buenas|hey|buenos días|buenas tardes|buenas noches)\b/.test(n))return `Hola 👋 Soy CitaBot de ${businessName}. Puedo ayudarte con citas, servicios y reservas. ¿Qué necesitas?`;if(/\b(cita|reserva|agenda|disponib|horario)\b/.test(n))return `Claro 👍 Puedo ayudarte a gestionar una cita o reserva. Dime qué servicio necesitas y qué día te interesa.`;if(/\b(servicio|servicios|precio|precios|costo|costos)\b/.test(n))return `Con gusto. Dime qué servicio te interesa y te doy la información disponible.`;return `Gracias por escribir a ${businessName} 👋. Puedo ayudarte con citas, reservas y servicios. Cuéntame qué necesitas.`}
async function loadDayAppointments(businessId:string,dayStart:Date,dayEnd:Date){
 const rows:any[]=[];
 const pageSize=500;
 for(let offset=0;offset<5000;offset+=pageSize){
  const {data,error}=await sb.from("appointments")
   .select("staff_id,starts_at,ends_at,status")
   .eq("business_id",businessId)
   .lt("starts_at",dayEnd.toISOString())
   .gt("ends_at",dayStart.toISOString())
   .order("starts_at",{ascending:true})
   .range(offset,offset+pageSize-1);
  if(error)throw error;
  rows.push(...(data||[]));
  if(!data||data.length<pageSize)return rows;
 }
 // Fail closed rather than report a false free slot if an exceptionally busy
 // business exceeds the safety cap. A caller can retry after narrowing the date.
 throw new Error("AVAILABILITY_APPOINTMENT_LIMIT_REACHED");
}
async function aiReply(businessId:string,text:string,customerId:string,customerName:string,businessName:string){
 const [biz,services,hours,recent,staff]=await Promise.all([
  sb.from("businesses").select("name,description,category,city,phone,whatsapp,timezone").eq("id",businessId).maybeSingle(),
  sb.from("services").select("id,name,description,duration_minutes,price,active").eq("business_id",businessId).eq("active",true).order("name"),
  sb.from("business_hours").select("day_of_week,opening_time,closing_time,opens_at,closes_at,is_open,closed").eq("business_id",businessId).order("day_of_week"),
  sb.from("messages").select("direction,body,created_at").eq("business_id",businessId).eq("customer_id",customerId).order("created_at",{ascending:false}).limit(8),
  sb.from("staff").select("id,name,active").eq("business_id",businessId).eq("active",true).order("name")
 ]);
 if(biz.error)throw biz.error;
 if(services.error)throw services.error;
 if(hours.error)throw hours.error;
 if(recent.error)throw recent.error;
 if(staff.error)throw staff.error;

 let timeZone=String(biz.data?.timezone||"America/Bogota");
 try{new Intl.DateTimeFormat("en-US",{timeZone});}catch{timeZone="America/Bogota";}
 const now=new Date();
 const activeServices=services.data||[];
 const activeStaff=staff.data||[];
 const conversationMessages=(recent.data||[]).reverse();
 const availabilityText=buildAvailabilityConversationText(conversationMessages,text);
 const request=parseAvailabilityRequest(availabilityText,{
  now,
  timeZone,
  services:activeServices.map((item:any)=>({id:String(item.id),name:String(item.name),duration_minutes:Number(item.duration_minutes)})),
  staff:activeStaff.map((item:any)=>({id:String(item.id),name:String(item.name)}))
 });

 if(request.state==="needs_service"){
  if(!activeServices.length)return "Este negocio todavía no ha configurado servicios para reservar en CitaBot. Te recomiendo contactar directamente al negocio.";
  const names=activeServices.slice(0,6).map((item:any)=>String(item.name)).join(", ");
  return `Claro, puedo revisar la agenda. ¿Qué servicio deseas reservar? Estos son los servicios activos: ${names}.`;
 }
 if(request.state==="needs_date"){
  return `Para ${request.service.name}, ¿qué día te gustaría venir? Puedes decir hoy, mañana o una fecha como 15/12/2026.`;
 }
 if(request.state==="needs_staff"){
  const names=request.availableStaff.map((person:any)=>person.name).join(", ");
  return `¿Con qué profesional deseas reservar? Los disponibles en el negocio son: ${names}.`;
 }
 if(request.state==="ready"){
  const today=parseRequestedLocalDate("hoy",now,timeZone);
  if(!today)throw new Error("BUSINESS_LOCAL_DATE_UNAVAILABLE");
  const latest=new Date(`${today}T12:00:00Z`);
  latest.setUTCDate(latest.getUTCDate()+365);
  const latestDate=latest.toISOString().slice(0,10);
  if(request.date<today||request.date>latestDate){
   return "Puedo revisar fechas desde hoy y hasta los próximos 365 días. ¿Qué otra fecha te sirve?";
  }
  const nextDate=new Date(`${request.date}T00:00:00Z`);
  nextDate.setUTCDate(nextDate.getUTCDate()+1);
  const followingDate=nextDate.toISOString().slice(0,10);
  const dayStart=zonedLocalDateTimeToUtc(request.date,"00:00",timeZone);
  const dayEnd=zonedLocalDateTimeToUtc(followingDate,"00:00",timeZone);
  if(!dayStart||!dayEnd)throw new Error("INVALID_BUSINESS_LOCAL_DAY");
  const appointments=await loadDayAppointments(businessId,dayStart,dayEnd);
  const availability=computeAvailabilitySlots({
   date:request.date,
   timeZone,
   now,
   hours:hours.data||[],
   serviceDurationMinutes:Number(request.service.duration_minutes),
   staff:activeStaff.map((item:any)=>({id:String(item.id),name:String(item.name)})),
   selectedStaffId:request.staff?.id||null,
   appointments,
   requestedTime:request.requestedTime,
   maxSlots:5
  });
  if(!availability.hoursConfigured){
   return "Ese negocio todavía no tiene configurado el horario de atención para ese día. Te recomiendo confirmar el horario directamente con el negocio.";
  }
  if(availability.closed){
   return "El negocio aparece cerrado ese día. ¿Quieres revisar otra fecha?";
  }
  return formatAvailabilityReply({
   serviceName:request.service.name,
   date:request.date,
   slots:availability.slots,
   requestedTime:request.requestedTime,
   timeZone,
   staffWasRequested:Boolean(request.staff)
  });
 }

 const context={
  business:biz.data||{name:businessName},
  services:activeServices,
  hours:hours.data||[],
  recent_messages:(recent.data||[]).reverse(),
  customer_name:customerName||"Cliente",
  availability_lookup:"Solo se calcula disponibilidad cuando el cliente identifica un servicio y una fecha. Si falta alguno, pregunta por un solo dato. Nunca afirmes que una cita quedó apartada o confirmada desde este asistente."
 };
 if(!OPENAI_API_KEY||!OPENAI_MODEL)return automaticReply(text,businessName);
 const prompt=buildWhatsAppAssistantPrompt(context,text);
 const aiController=new AbortController();
 const aiTimeout=setTimeout(()=>aiController.abort(),12000);
 let r:Response;
 try{
  r=await fetch("https://api.openai.com/v1/responses",{
   method:"POST",
   headers:{Authorization:`Bearer ${OPENAI_API_KEY}`,"Content-Type":"application/json"},
   body:JSON.stringify({model:OPENAI_MODEL,input:prompt,max_output_tokens:220}),
   signal:aiController.signal
  });
 }finally{clearTimeout(aiTimeout);}
 const data=await r.json().catch(()=>({}));
 if(!r.ok)throw new Error(`OpenAI failed (${r.status})`);
 const rateCard=parseOpenAiRateCard({
  inputUsdPerMillion:Deno.env.get("OPENAI_INPUT_USD_PER_MILLION_TOKENS"),
  outputUsdPerMillion:Deno.env.get("OPENAI_OUTPUT_USD_PER_MILLION_TOKENS"),
  cachedInputUsdPerMillion:Deno.env.get("OPENAI_CACHED_INPUT_USD_PER_MILLION_TOKENS"),
  scheduleVersion:Deno.env.get("OPENAI_PRICE_SCHEDULE_VERSION")
 });
 console.info("CITABOT_OPENAI_USAGE",JSON.stringify(buildOpenAiUsageEvent({
  source:"whatsapp_webhook",businessId,model:OPENAI_MODEL,
  requestId:r.headers.get("x-request-id"),response:data,rateCard
 })));
 const out=typeof data.output_text==="string"?data.output_text.trim():"";
 return out||automaticReply(text,businessName);
}
Deno.serve(async(req)=>{if(req.method==="OPTIONS")return new Response("ok",{headers:cors});if(req.method==="GET"){const u=new URL(req.url),mode=u.searchParams.get("hub.mode"),t=u.searchParams.get("hub.verify_token"),c=u.searchParams.get("hub.challenge");const check=validateWhatsAppWebhookChallenge(mode,t,c,VERIFY_TOKEN);console.log("CITABOT_WEBHOOK_VERIFY",JSON.stringify({mode_valid:mode==="subscribe",token_present:Boolean(t),challenge_present:Boolean(c),configured:Boolean(VERIFY_TOKEN),ok:check.ok}));if(!VERIFY_TOKEN)return new Response("Webhook verification is not configured",{status:503,headers:cors});if(check.ok)return new Response(check.challenge,{status:200,headers:cors});return new Response("Forbidden",{status:403,headers:cors})}if(req.method!=="POST")return new Response("Method not allowed",{status:405,headers:cors});try{const raw=await req.text();const sig=req.headers.get("x-hub-signature-256");console.log("CITABOT_WEBHOOK_POST_RECEIVED",JSON.stringify({signature_present:Boolean(sig),payload_bytes:raw.length}));if(!APP_SECRET)return new Response("Webhook signature validation is not configured",{status:503,headers:cors});const signatureOk=await verifySignature(raw,sig);console.log("CITABOT_WEBHOOK_SIGNATURE",JSON.stringify({ok:signatureOk}));if(!signatureOk)return new Response("Invalid signature",{status:401,headers:cors});const body=JSON.parse(raw);const entries=Array.isArray(body?.entry)?body.entry:[];console.log("CITABOT_WEBHOOK_PAYLOAD",JSON.stringify({entries:entries.length}));for(const entry of entries)for(const change of entry.changes??[]){const value=change.value??{},phoneId=value.metadata?.phone_number_id;if(!phoneId){console.warn("CITABOT_WEBHOOK_NO_PHONE_ID");continue}const {data:integration,error:ie}=await sb.from("business_integrations").select("business_id").eq("whatsapp_phone_number_id",phoneId).eq("provider","whatsapp").eq("enabled",true).maybeSingle();if(ie)throw ie;console.log("CITABOT_WEBHOOK_INTEGRATION",JSON.stringify({integration_found:Boolean(integration?.business_id)}));if(!integration?.business_id)continue;const businessId=integration.business_id;const {data:sub,error:se}=await sb.from("subscriptions").select("plan,status,trial_ends_at").eq("business_id",businessId).maybeSingle();if(se)throw se;const paidPlan=(sub?.status==="active"&&["professional","premium"].includes(String(sub?.plan||"").toLowerCase()))||(sub?.status==="trialing"&&sub?.plan==="trial"&&sub?.trial_ends_at&&new Date(sub.trial_ends_at)>new Date());const {data:business,error:be}=await sb.from("businesses").select("name").eq("id",businessId).maybeSingle();if(be)throw be;const businessName=business?.name||"este negocio";for(const status of value.statuses??[]){const newStatus=["sent","delivered","read","failed"].includes(status.status)?status.status:null;if(newStatus)await sb.from("messages").update({status:newStatus}).eq("business_id",businessId).eq("provider_message_id",status.id)}for(const m of value.messages??[]){const from=m.from??null,pid=m.id??null;if(!from||!pid)continue;const text=m.text?.body??(m.type?`[${m.type}]`:"");if(!text)continue;const providerTimestamp=parseWhatsAppProviderTimestamp(m.timestamp);if(!providerTimestamp)console.warn("CITABOT_WEBHOOK_INVALID_PROVIDER_TIMESTAMP",JSON.stringify({type:m.type||"unknown"}));console.log("CITABOT_WEBHOOK_MESSAGE",JSON.stringify({type:m.type||"unknown"}));const profileName=value.contacts?.find((c:any)=>c.wa_id===from)?.profile?.name||"Cliente WhatsApp";const normalizedFrom=String(from).replace(/\D/g,"");const {data:existing,error:ee}=await sb.from("messages").select("id,customer_id,provider_timestamp,direction").eq("business_id",businessId).eq("provider_message_id",pid).maybeSingle();if(ee)throw ee;if(existing?.id){if(!existing.provider_timestamp&&providerTimestamp&&existing.direction==="inbound"){const backfill=await sb.from("messages").update({provider_timestamp:providerTimestamp}).eq("id",existing.id).eq("direction","inbound").is("provider_timestamp",null).select("id").maybeSingle();if(backfill.error)throw backfill.error;}if(existing.direction==="inbound"&&isWhatsAppOptOut(text)){let optedOutCustomerId=existing.customer_id??null;if(!optedOutCustomerId){const {data:existingCustomer,error:existingCustomerError}=await sb.from("customers").select("id").eq("business_id",businessId).eq("phone_normalized",normalizedFrom).maybeSingle();if(existingCustomerError)throw existingCustomerError;optedOutCustomerId=existingCustomer?.id??null;}if(!optedOutCustomerId)throw new Error("OPTOUT_CUSTOMER_LOOKUP_FAILED");await ensureCustomerWhatsAppOptOut(businessId,String(optedOutCustomerId));}console.log("CITABOT_WEBHOOK_DUPLICATE");continue}const {data:customer,error:ce}=await sb.from("customers").select("id,name").eq("business_id",businessId).eq("phone_normalized",normalizedFrom).maybeSingle();if(ce)throw ce;let customerId=customer?.id??null;let customerName=customer?.name||profileName;if(!customerId){const r=await sb.from("customers").insert({business_id:businessId,name:profileName,phone:normalizedFrom}).select("id,name").single();if(r.error){if(r.error.code!=="23505")throw r.error;const r2=await sb.from("customers").select("id,name").eq("business_id",businessId).eq("phone_normalized",normalizedFrom).maybeSingle();if(r2.error)throw r2.error;customerId=r2.data?.id??null;customerName=r2.data?.name||profileName}else{customerId=r.data.id;customerName=r.data.name}}if(!customerId)throw new Error("CUSTOMER_LOOKUP_FAILED");const ins=await sb.from("messages").insert({business_id:businessId,customer_id:customerId,channel:"whatsapp",direction:"inbound",body:text,provider_message_id:pid,provider_timestamp:providerTimestamp,status:"received"});if(ins.error&&ins.error.code!=="23505")throw ins.error;if(ins.error?.code==="23505"){if(isWhatsAppOptOut(text))await ensureCustomerWhatsAppOptOut(businessId,String(customerId));continue}await markRead(phoneId,pid);
if(isWhatsAppOptOut(text)){
 await ensureCustomerWhatsAppOptOut(businessId,String(customerId));
 const acknowledgement="Entendido. Registramos tu solicitud y no enviaremos mensajes proactivos por WhatsApp. Gracias.";
 if(isInsideWhatsAppCustomerServiceWindow(providerTimestamp)){
  try{
   const sent=await sendWhatsAppText(phoneId,from,acknowledgement);
   const outId=sent.messages?.[0]?.id??null;
   const out=await sb.from("messages").insert({business_id:businessId,customer_id:customerId,channel:"whatsapp",direction:"outbound",body:acknowledgement,provider_message_id:outId,status:"sent"});
   if(out.error&&out.error.code!=="23505")logBackendFailure("CITABOT_OPTOUT_ACK_HISTORY_FAILED",out.error);
  }catch(e){logBackendFailure("CITABOT_OPTOUT_ACK_FAILED",e);}
 }else{
  console.log("CITABOT_OPTOUT_ACK_SKIPPED_CLOSED_WINDOW",JSON.stringify({business_id:businessId,provider_timestamp_valid:Boolean(providerTimestamp)}));
 }
 console.log("CITABOT_WHATSAPP_OPTOUT_RECORDED",JSON.stringify({business_id:businessId,source:"inbound_keyword"}));
 continue;
}
if(paidPlan){if(!ACCESS_TOKEN){console.warn("CITABOT_WHATSAPP_AUTOREPLY_SKIPPED_NO_ACCESS_TOKEN");continue;}if(!isInsideWhatsAppCustomerServiceWindow(providerTimestamp)){console.log("CITABOT_AUTOREPLY_SKIPPED_CLOSED_WINDOW",JSON.stringify({business_id:businessId,provider_timestamp_valid:Boolean(providerTimestamp)}));continue;}let response="";try{response=await aiReply(businessId,text,customerId,customerName,businessName)}catch(e){logBackendFailure("CITABOT_AI_FALLBACK",e);response=automaticReply(text,businessName)}const sent=await sendWhatsAppText(phoneId,from,response);const outId=sent.messages?.[0]?.id??null;const out=await sb.from("messages").insert({business_id:businessId,customer_id:customerId,channel:"whatsapp",direction:"outbound",body:response,provider_message_id:outId,status:"sent"});if(out.error&&out.error.code!=="23505")throw out.error;}}}console.log("CITABOT_WEBHOOK_COMPLETED",JSON.stringify({ok:true}));return new Response(JSON.stringify({ok:true}),{status:200,headers:{...cors,"Content-Type":"application/json"}})}catch(e){logBackendFailure("CITABOT_WEBHOOK_ERROR",e);return new Response(JSON.stringify({error:"No se pudo procesar el webhook."}),{status:500,headers:{...cors,"Content-Type":"application/json"}})}});