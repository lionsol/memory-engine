import { calcRealtimeConf } from "../../memory-confidence.js";
import markers from "../../checkpoint/episode-items.cjs";

const creds = /(?:\b(?:api[ _-]?key|password|passwd|authorization|(?:access|refresh|auth)[ _-]?token|token|secret[ _-]?key)|密码|口令|密钥)["' \t]*[:=：]\s*["']?[^\s"',，;；]+|\bbearer\s+(?:token\s+)?[\w.~+/=-]{10,}|-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|\b(?:sk-[\w-]{16,}|gh[pousr]_[\w]{20,}|github_pat_\w{24,}|AKIA[A-Z0-9]{16}|AIza[\w-]{30,}|xox[baprs]-[\w-]{15,})|:\/\/[^@\s/:]+:[^@\s/]+@/iu;
const pii = {
 email:/[\w.%+-]+@[\w.-]+\.[a-z]{2,}\b/iu,
 phone:/(?<![a-z0-9])(?:\+?86[ -]?)?1[3-9]\d[ -]?\d{4}[ -]?\d{4}(?![a-z0-9])|(?:电话|手机|tel|phone)\s*[:：=]\s*\+?[\d() -]{7,20}/iu,
 identity:/(?<![a-z0-9])[1-9]\d{5}(?:19|20)\d\d(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dx](?![a-z0-9])|(?:护照号|证件号|身份证号|passport)\s*[:：=]?\s*[a-z\d]{7,20}/iu,
 finance:/(?:银行卡号?|银行账号|银行账户|卡号|券商账号|资金账号|信用卡号|iban)\s*[:：=]?\s*[a-z\d][\d -]{6,25}/iu,
};
function cardNumber(text) {
 return [...text.matchAll(/(?<![a-z0-9])\d(?:[ -]?\d){12,18}(?![a-z0-9])/giu)].some(m=>{
 const v=m[0].replace(/\D/g,'');
 return new Set(v).size>3 && /^[3456]/.test(v) && [...v].reverse().reduce((s,x,i)=>s+(i%2?(2*x>9?2*x-9:2*x):+x),0)%10===0;
 });
}
const pool = new Set(['episodic','preference','kg_node','project','workflow','workflow_rule','user_identity','core_profile']);
const rawPattern = /\braw[_ -]?log\b|\bLOG_LINE\b|Traceback \(most recent call last\)|(?:^|\n)\s*at\s+(?:Object\.|[\w.]+ \(.+:\d+:\d+\))|(?:^|\n)\s*(?:stderr|stdout|tool_result|tool_output)\s*[:=]|(?:^|\n)\s*\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d[^\n]{0,30}\b(?:error|warn|info|debug|fatal)\b|(?:^|\n)\s*(?:user|assistant|system|tool)\s*:\s+\S/iu;
const label = /排班|通讯录|家庭住址|收件地址|住址[:：]|真实姓名|我叫|姓名[:：]|值班/iu;

export function operationalBlock(text) {
  return /(?:^|\n)\s*(?:\[\d{4}-\d\d-\d\d[ T][\d:.Z+-]+\]\s*\S|\{[^\n]{0,80}"(?:tool_call_id|stdout|stderr|exit_code|tool_result)"\s*:)/imu.test(text) ||
    rawPattern.test(text) ||
    /(?:^|\n)\s*(?:\[(?:ERROR|WARN|INFO|DEBUG)\]|(?:ERROR|WARN|INFO|DEBUG)\s*[:\-]|(?:TypeError|SyntaxError|Exception):\s|at Object\.|Traceback\b)|\b(?:stack trace|at Object\.)\s*[:(]/iu.test(text);
}

export function privateContent(text) {
  const value = text.normalize("NFKC").replace(/[\u200b-\u200f\ufeff]/gu, "");
  return /<!--\s*no-recall\s*-->|#(?:private|secret|personal_data)\b|(?:^|[\s/])(?:private|personal_data|secret|confidential)(?:\/|:\s*true)|(?:密码|口令|密钥|token|api[ _-]?key)\s*(?:是|为)\s*\S/iu.test(value) ||
    creds.test(value) || label.test(value) || cardNumber(value) ||
    Object.values(pii).some(re => re.test(value)) ||
    /(?:^|[\s/])#(?:personal|sensitive)\b|(?:我的姓名|家庭地址|详细地址|我住在|收货地址|我的名字)|\b(?:pwd|secret|client_secret|access_key|passphrase)\s*["']?\s*[:=]\s*\S|(?:^|\s)eyJ[\w-]+\.[\w-]+\.[\w-]+/iu.test(value);
}

// Only a host-built per-turn route can provide this evidence.
export function ownerDirect(event, ctx) {
  const route = ctx?.channelContext;
  if (event?.senderIsOwner !== true || ctx?.agentId !== "main" || ctx.trigger !== "user" ||
      route?.ownerTrustOrigin !== "control_ui_direct_v1" || route.chat?.type !== "direct" ||
      ctx.sessionKey !== "agent:main:owner-trust" || ctx.messageProvider !== "webchat" || !ctx.sessionId) return false;
  for (const source of [event, ctx]) {
    for (const key of ["chatType","chat_type","chat"]) {
      if (key in source && !["direct","interactive_user_chat"].includes(source[key])) return false;
    }
    for (const key of ["messageRole","message_role","role","trigger"]) {
      if (key in source && source[key] !== "user") return false;
    }
    for (const key of ["agentId","agent_id","agent","agentName"]) {
      if (key in source && source[key] !== "main") return false;
    }
    if ("sessionKey" in source && source.sessionKey !== ctx.sessionKey) return false;
    if ("sessionId" in source && source.sessionId !== ctx.sessionId) return false;
  }
  return true;
}

export function trustRisk(memory, payload, now = Math.floor(Date.now()/1000)) {
  const { source, classification, lifecycle: l } = memory;
  if (!pool.has(classification.category) || source.core_source === "sessions" ||
      /(?:^|\/)(?:raw[-_ ]?logs?|dreaming|tool[-_ ]?outputs?|sessions)(?:[./_-]|$)/iu.test(source.path))
    return "excluded_source";
  if (l.management !== "managed") return "unmanaged_memory";
  const score = calcRealtimeConf({ confidence: l.confidence, base_tau: l.base_tau_days,
    last_confidence_update: l.last_confidence_update, hit_count: l.hit_count,
    is_protected: l.protected, conflict_flag: l.conflict }, now);
  if (!Number.isFinite(score) || score < 0.2) return "low_realtime_confidence";
  if (privateContent([source.path,source.text,payload.title,payload.summary,payload.source_hint].join("\n")))
    return "private_content";
  if (operationalBlock(source.text)) return "operational_content";
  return null;
}

function anchors(memory) {
  const keys = ["id:"+memory.memory_id, "body:"+memory.content_ref.content_hash];
  for (const item of markers.episodeItems(memory.source.path, memory.source.text) || [])
    keys.push("checkpoint:"+item.key);
  return keys;
}

export function setDisclosureBlock(db, memory, deny) {
  const id = memory.memory_id;
  return db.transaction(() => {
    if (deny) {
      const insert = db.prepare("INSERT OR IGNORE INTO disclosure_blocks (memory_id, anchor) VALUES (?,?)");
      for (const key of anchors(memory)) insert.run(id,key);
    } else {
      db.prepare("DELETE FROM disclosure_blocks WHERE memory_id=?").run(id);
    }
    return isBlocked(db,memory,false);
  })();
}

export function isBlocked(db, memory, trust) {
  if (!trust && !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='disclosure_blocks'").get()) return false;
  const check = db.prepare("SELECT 1 FROM disclosure_blocks WHERE anchor=? LIMIT 1");
  if (anchors(memory).some(key => check.get(key))) return true;
  return trust && !!db.prepare("SELECT 1 FROM disclosure_attestations WHERE state='revoked' AND (memory_id=? OR source_content_hash=?) LIMIT 1")
    .get(memory.memory_id,memory.content_ref.content_hash);
}
