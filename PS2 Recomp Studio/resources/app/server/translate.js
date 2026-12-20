// PS2 Recomp Studio: turns the engine's generated C++ (one unit per 16 KB of the game's R5900 code) into C11 or Rust.
// Every statement is parsed into a typed tree and written out again in the other language: memory, branches, calls, integer,
// float and common 128-bit instructions are native (ee/ee.h, ee/ee.rs). What is left to the PS2 runtime (devices, system calls,
// vector unit 0, rare 128-bit instructions) is called by name through ee_ops.cpp.
// Runs as a program of its own, so the Studio's window stays responsive:
//   node translate.js <folder with the copied C++> <c|rust|cpp> <names.json> <result.json>
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const FORMAT = 2; // 1: the first C/Rust export, mostly calls into C++ helpers
export const language = p => ["c","rust"].includes(p.opts?.sourceLang) ? p.opts.sourceLang : "cpp";
export const suffix = p => ({cpp:"",c:"-C",rust:"-Rust"})[language(p)];

const REGS = "ZERO AT V0 V1 A0 A1 A2 A3 T0 T1 T2 T3 T4 T5 T6 T7 S0 S1 S2 S3 S4 S5 S6 S7 T8 T9 K0 K1 GP SP FP RA".split(" ");
// written natively in ee.h and ee.rs; everything else goes to the runtime with a ps2_ prefix
const NATIVE = new Set(("set32 set64 ld8 ld16 ld32 ld64 ld128 st8 st16 st32 st64 st128 lwl lwr ldl ldr swl swr sdl sdr fpu_compare " +
  "fp::key fp::max fp::min fp::cvt_s_w fp::cvt_w_s fp::ee::add fp::ee::sub fp::ee::mul fp::ee::madd fp::ee::msub fp::ee::div " +
  "mmi::mult mmi::multu mmi::madd mmi::maddu mmi::div mmi::divu mmi::paddub mmi::psubb mmi::por mmi::pand mmi::pxor mmi::pnor " +
  "mmi::pcpyld mmi::pcpyud mmi::pextlw").split(" "));
const RETURNS = { ld8:"u8", ld16:"u16", ld32:"u32", ld64:"u64", "fp::key":"i32", mfc0:"u32", cfc1:"u32", cfc2:"u32", mfperf:"u32", eret:"u32",
  "vu::rand_next":"u32", preempt:"bool", cpcond0:"bool", vu0_busy:"bool", "fp::max":"u32", "fp::min":"u32", "fp::cvt_s_w":"u32", "fp::cvt_w_s":"u32" };
const returnsOf = n => RETURNS[n] || (n.startsWith("fp::ee::") ? "u32" : "void");
const PARAMS = { st8:["u32","u8"], st16:["u32","u16"], st32:["u32","u32"], st64:["u32","u64"], set64:["reg","u64"], fpu_compare:["cpu","bool"],
  "mmi::mult":["cpu","i32","u32","u32"] };
for (const n of ["multu","madd","maddu","div","divu"]) PARAMS["mmi::"+n] = PARAMS["mmi::mult"];
const CTYPE = { u8:"uint8_t",u16:"uint16_t",u32:"uint32_t",u64:"uint64_t",i8:"int8_t",i16:"int16_t",i32:"int32_t",i64:"int64_t",bool:"bool",reg:"Reg128*",vu0:"Vu0Regs*",cpu:"Cpu*",str:"const char*",void:"void",fcr:"uint32_t*" };
const RTYPE = { reg:"*mut Reg128",vu0:"*mut Vu0Regs",cpu:"*mut Cpu",str:"*const core::ffi::c_char",fcr:"*mut u32" };
const BITS = { u8:8,u16:16,u32:32,u64:64,i8:8,i16:16,i32:32,i64:64,bool:1 };
const CPP_TYPES = { "std::uint8_t":"u8","std::uint16_t":"u16","std::uint32_t":"u32","std::uint64_t":"u64","std::int8_t":"i8","std::int16_t":"i16","std::int32_t":"i32","std::int64_t":"i64","bool":"bool","int":"i32","unsigned":"u32","Reg128":"reg" };
const CONSTS = { kMaxDepth:"u32", kUnwind:"u32", kFpuCondition:"u32", "fp::kSign":"u32", "fp::kAbs":"u32" };
const REG_FIELDS = { d:"u64", sd:"i64", w:"u32", sw:"i32", h:"u16", sh:"i16", b:"u8", sb:"i8" };
const CPU_FIELDS = { sa:"u32", pc:"u32", budget:"i32", base:"u32", facc:"u32", fcr31:"u32", pcr_at:"u64" };
const VU_FIELDS = { q:"u32", p:"u32", i:"u32", r:"u32", mac:"u32", status:"u32", clip:"u32", cmsar0:"u32", tpc:"u32" };
const hex8 = a => a.toString(16).toUpperCase().padStart(8,"0");

// ------------------------------------------------------------ tokens --
const TOKEN = /\s*(?:\/\/[^\n]*|(\[\[[^\]]*\]\])|([A-Za-z_]\w*(?:::\w+)*(?:<[A-Za-z0-9_:, ]*>(?=\())?)|(0x[0-9A-Fa-f]+|\d+)([uUlL]*)|("(?:[^"\\]|\\.)*")|(<<=|>>=|<<|>>|<=|>=|==|!=|&&|\|\||[-+*\/%&|^]=|[-+*\/%&|^~!<>=?:;,.(){}\[\]]))/y;
function tokenize(text) {
  const out = [];
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < text.length) {
    const at = TOKEN.lastIndex, m = TOKEN.exec(text);
    if (!m) { if (!text.slice(at).trim()) break; throw Error("cannot read: " + text.slice(at, at+60).trim()); }
    const end = TOKEN.lastIndex;
    if (m[1]) { if (m[1].includes("musttail")) out.push({ t:"tail", v:"tail", at, end }); }
    else if (m[2]) out.push({ t:"id", v:m[2], at, end });
    else if (m[3]) out.push({ t:"num", v:m[3], s:(m[4]||"").toLowerCase(), at, end });
    else if (m[5]) out.push({ t:"str", v:m[5], at, end });
    else if (m[6]) out.push({ t:"op", v:m[6], at, end });
  }
  out.push({ t:"end", v:"", at:text.length, end:text.length });
  return out;
}

// ------------------------------------------------------------ parser --
const wrapTo = (v,t) => t[0]==="u" ? BigInt.asUintN(BITS[t],v) : BigInt.asIntN(BITS[t],v);
const num = (v,t,hex=false) => ({ k:"num", v:wrapTo(BigInt(v),t), type:t, hex });
const promote = t => t==="bool" || BITS[t]<32 ? "i32" : t;
function common(a,b) {
  a=promote(a); b=promote(b);
  if (a===b) return a;
  if (a==="u64"||b==="u64") return "u64";
  if (a==="i64"||b==="i64") return "i64";
  return "u32";
}
const PREC = { "||":1,"&&":2,"|":3,"^":4,"&":5,"==":6,"!=":6,"<":7,">":7,"<=":7,">=":7,"<<":8,">>":8,"+":9,"-":9,"*":10,"/":10,"%":10 };
const COMPARE = new Set(["==","!=","<",">","<=",">="]);
const same = (a,b) => a.k===b.k && (a.k==="num" ? a.v===b.v : a.k==="var" ? a.name===b.name : false);

class Parser {
  constructor(text, entryTable) { this.text=text; this.toks=tokenize(text); this.p=0; this.vars=new Map([["entry","u32"],["depth","u32"],["B","u32"]]); this.entryTable=entryTable; }
  get cur() { return this.toks[this.p]; }
  is(v) { const t=this.cur; return t.v===v && t.t!=="str"; }
  eat(v) { if (this.is(v)) { this.p++; return true; } return false; }
  need(v) { if (!this.eat(v)) throw Error("expected '"+v+"' at: "+this.text.slice(this.cur.at,this.cur.at+80).trim()); }

  expr() { return this.ternary(); }
  ternary() {
    const c=this.binary(1);
    if (!this.eat("?")) return c;
    const a=this.expr(); this.need(":"); const b=this.expr();
    return { k:"sel", c, a, b, type:a.type===b.type ? a.type : common(a.type,b.type) };
  }
  binary(min) {
    let a=this.unary();
    for (;;) {
      const op=this.cur.v, prec=this.cur.t==="op" ? PREC[op] : 0;
      if (!prec || prec<min) return a;
      this.p++;
      a=binary(op,a,this.binary(prec+1));
    }
  }
  unary() {
    if (this.eat("!")) { const e=this.unary(); return { k:"not", e, type:"bool" }; }
    if (this.eat("~")) { const e=this.unary(), t=promote(e.type); return e.k==="num" ? num(~e.v,t,true) : { k:"inv", e, type:t }; }
    if (this.eat("-")) { const e=this.unary(), t=promote(e.type); if (e.k!=="num") throw Error("unary minus"); return num(-e.v,t); }
    return this.primary();
  }
  primary() {
    const t=this.cur;
    if (this.eat("(")) { const e=this.expr(); this.need(")"); return e; }
    this.p++;
    if (t.t==="num") return num(t.v, t.s.includes("ll") ? (t.s.includes("u")?"u64":"i64") : t.s.includes("u") ? "u32" : "i32", t.v.startsWith("0x"));
    if (t.t==="str") return { k:"str", v:t.v, type:"str" };
    if (t.t!=="id") throw Error("unexpected '"+t.v+"'");
    if (t.v==="true"||t.v==="false") return { k:"bool", v:t.v==="true", type:"bool" };
    if (t.v==="static_cast") { throw Error("bad cast"); }
    const cast=t.v.match(/^static_cast<([\w:]+)>$/);
    if (cast) {
      const type=CPP_TYPES[cast[1]]; if (!type) throw Error("type "+cast[1]);
      this.need("("); const e=this.expr(); this.need(")");
      return castTo(e,type);
    }
    if (t.v==="c") return this.member();
    if (this.is("(")) {
      this.p++;
      const args=[];
      if (!this.eat(")")) do args.push(this.expr()); while (this.eat(",") || (this.need(")"),false));
      return { k:"call", name:t.v, args, type:returnsOf(t.v.replace(/<.*/,"")) };
    }
    if (CONSTS[t.v]) return { k:"const", name:t.v.replace("fp::",""), type:CONSTS[t.v] };
    if (this.vars.has(t.v)) {
      const type=this.vars.get(t.v);
      return type==="reg" ? this.reg({ k:"var", name:t.v, type }) : { k:"var", name:t.v, type };
    }
    if (t.v===this.entryTable) { this.need("["); const i=this.expr(); this.need("]"); return { k:"entries", name:t.v, i, type:"u16" }; }
    throw Error("unknown name "+t.v);
  }
  index(max) { this.need("["); const t=this.cur; if (t.t!=="num" || +t.v>=max) throw Error("index "+t.v); this.p++; this.need("]"); return +t.v; }
  reg(base) {
    if (!this.eat(".")) return base;
    const f=this.cur.v; this.p++;
    if (!REG_FIELDS[f]) throw Error("register field "+f);
    return { k:"field", base, f, i:this.index(128/BITS[REG_FIELDS[f]]), type:REG_FIELDS[f] };
  }
  member() {
    if (!this.eat(".")) return { k:"cpu", type:"cpu" };
    const f=this.cur.v; this.p++;
    if (f==="r") return this.reg({ k:"r", i:this.index(32), type:"reg" });
    if (f==="hi"||f==="lo") return this.reg({ k:"cf", f, type:"reg" });
    if (f==="f") return { k:"f", i:this.index(32), type:"u32" };
    if (CPU_FIELDS[f]) return { k:"cf", f, type:CPU_FIELDS[f] };
    if (f!=="vu0") throw Error("processor field "+f);
    if (!this.eat(".")) return { k:"vu0", type:"vu0" };
    const g=this.cur.v; this.p++;
    if (g==="vf") return this.reg({ k:"vf", i:this.index(32), type:"reg" });
    if (g==="acc") return this.reg({ k:"vufield", f:"acc", type:"reg" });
    if (g==="vi") return { k:"vi", i:this.index(16), type:"u16" };
    if (VU_FIELDS[g]) return { k:"vufield", f:g, type:"u32" };
    throw Error("vector unit field "+g);
  }

  // a statement; C++ the parser does not know (a lambda, say) becomes { k:"raw" } as long as it has no control flow
  stmt() {
    const start=this.p;
    try { return this.statement(); }
    catch (e) {
      const at=this.toks[start].at;
      let i=start, depth=0;
      for (;; i++) {
        const t=this.toks[i];
        if (t.t==="end") throw e;
        if (t.v==="("||t.v==="{") depth++;
        if (t.v===")"||t.v==="}") depth--;
        if (t.v===";" && depth===0) break;
        if (depth<0) throw e;
      }
      const text=this.text.slice(at,this.toks[i].end).trim();
      if (/\b(goto|musttail|const|if|switch)\b/.test(text) || /^return/.test(text) || [...this.vars.keys()].some(v => v.length<4 && v!=="B" && new RegExp("(?<![.\\w])"+v+"\\b").test(text)) || /\b(entry|depth)\b/.test(text))
        throw Error(e.message+" in: "+text.slice(0,200));
      if (/\bB\b/.test(text)) throw Error(e.message+" in: "+text.slice(0,200));
      this.p=i+1;
      return { k:"raw", text };
    }
  }
  statement() {
    if (this.eat("{")) {
      const saved=new Map(this.vars), body=[];
      while (!this.eat("}")) body.push(this.stmt());
      this.vars=saved;
      return { k:"block", body };
    }
    if (this.eat(";")) return { k:"block", body:[] };
    if (this.eat("if")) {
      this.need("("); const c=this.expr(); this.need(")");
      const a=this.stmt(), b=this.eat("else") ? this.stmt() : null;
      return { k:"if", c:truth(c), a, b };
    }
    if (this.eat("goto")) {
      const l=this.cur.v; this.p++; this.need(";");
      if (l==="dispatch_entry") return { k:"redispatch" };
      const m=l.match(/^L_([0-9A-F]{8})$/); if (!m) throw Error("label "+l);
      return { k:"goto", l:m[1] };
    }
    const tail=this.eat("tail");
    if (this.eat("return")) {
      if (this.eat(";")) return { k:"return" };
      if (!tail) throw Error("return with a value");
      const e=this.expr(); this.need(";");
      if (e.k!=="call" || e.args.length!==3 || e.args[0].k!=="cpu" || e.args[2].k!=="var" || e.args[2].name!=="depth") throw Error("tail call form");
      return { k:"tail", name:e.name, entry:e.args[1] };
    }
    if (tail) throw Error("musttail without return");
    this.eat("const");
    const t=this.cur, next=this.toks[this.p+1];
    if (t.t==="id" && CPP_TYPES[t.v] && next.t==="id") {
      this.p++;
      const type=CPP_TYPES[t.v], body=[];
      do {
        const name=this.cur.v; this.p++;
        let e=null;
        if (this.eat("=")) { e=this.expr(); if (type==="bool") e=truth(e); }
        this.vars.set(name,type);
        body.push({ k:"let", name, type, e });
      } while (this.eat(","));
      this.need(";");
      return body.length===1 ? body[0] : { k:"seq", body };
    }
    if (t.t==="id" && /^L_[0-9A-F]{8}$/.test(t.v) && next.v===":") throw Error("label inside a block");
    if (this.is("(") && next.v==="void" && this.toks[this.p+2].v===")") this.p+=3; // a load whose value nobody wants
    const e=this.expr();
    const op=this.cur.v;
    if (this.cur.t==="op" && /^([-+|&^]|<<|>>)?=$/.test(op)) {
      this.p++;
      const v=this.expr(); this.need(";");
      return { k:"set", to:e, op:op.slice(0,-1), v };
    }
    this.need(";");
    if (e.k!=="call") throw Error("expression without effect");
    return { k:"do", e };
  }
}
const truth = e => {
  if (e.type==="bool") {
    if (e.k==="not" && e.e.type!=="bool") return e.e.k==="num" ? { k:"bool", v:e.e.v===0n, type:"bool" } : { k:"bin", op:"==", a:e.e, b:num(0,e.e.type), type:"bool" };
    return e;
  }
  return e.k==="num" ? { k:"bool", v:e.v!==0n, type:"bool" } : { k:"bin", op:"!=", a:e, b:num(0,e.type), type:"bool" };
};
function castTo(e,type) {
  if (e.type===type) return e;
  if (e.k==="num") return num(e.v,type,e.hex);
  return { k:"cast", e, type };
}
/** a binary operation with C++'s type rules, and without the noise the engine writes (x + 0, 0 + 5) */
function binary(op,a,b) {
  if (op==="&&"||op==="||") return { k:"bin", op, a:truth(a), b:truth(b), type:"bool" };
  if (op==="<<"||op===">>") {
    const type=promote(a.type);
    if (a.k==="num" && b.k==="num") return num(op==="<<" ? a.v<<b.v : a.v>>b.v, type, a.hex);
    if (b.k==="num" && b.v===0n) return castTo(a,type);
    return { k:"bin", op, a:castTo(a,type), b, type };
  }
  const t=common(a.type,b.type);
  a=castTo(a,t); b=castTo(b,t);
  if (COMPARE.has(op)) {
    if (a.k==="num" && b.k==="num") return { k:"bool", type:"bool", v:op==="==" ? a.v===b.v : op==="!=" ? a.v!==b.v : op==="<" ? a.v<b.v : op===">" ? a.v>b.v : op==="<=" ? a.v<=b.v : a.v>=b.v };
    if (a.k==="num") return { k:"bin", op:{"<":">",">":"<","<=":">=",">=":"<="}[op]||op, a:b, b:a, type:"bool" };
    return { k:"bin", op, a, b, type:"bool" };
  }
  if (a.k==="num" && b.k==="num" && "+-|&^*".includes(op))
    return num(op==="+"?a.v+b.v:op==="-"?a.v-b.v:op==="|"?a.v|b.v:op==="&"?a.v&b.v:op==="^"?a.v^b.v:a.v*b.v, t, a.hex||b.hex);
  if (b.k==="num" && b.v===0n && "+-|^".includes(op)) return a;
  if (a.k==="num" && a.v===0n && "+|^".includes(op)) return b;
  return { k:"bin", op, a, b, type:t };
}

// ---------------------------------------------------------- simplify --
function usesVar(x,name) {
  if (!x || typeof x!=="object") return false;
  if (Array.isArray(x)) return x.some(y => usesVar(y,name));
  if (x.k==="var" && x.name===name) return true;
  return Object.values(x).some(y => typeof y==="object" && usesVar(y,name));
}
const ends = s => !!s && (s.k==="goto"||s.k==="return"||s.k==="tail"||s.k==="redispatch" ||
  (s.k==="block" && ends(s.body.at(-1))) || (s.k==="if" && ends(s.a) && ends(s.b)));
const hasLet = s => s.body.some(x => x.k==="let");
/** flattens blocks, folds constant conditions and puts "const bool t = x; if (t)" back together. Returns a list. */
function tidy(s) {
  if (s.k==="if") {
    if (s.c.k==="bool") return s.c.v ? tidy(s.a) : s.b ? tidy(s.b) : [];
    const a=tidy(s.a), b=s.b ? tidy(s.b) : [];
    if (!a.length && !b.length) return [{ k:"if", c:s.c, a:{ k:"block", body:[] }, b:null }];
    return [{ k:"if", c:s.c, a:{ k:"block", body:a }, b:b.length ? { k:"block", body:b } : null }];
  }
  if (s.k==="seq") return s.body;
  if (s.k!=="block") return [s];
  let body=[];
  const raw=[...s.body];
  // a condition taken before the delay slot that turns out constant
  if (raw[0]?.k==="let" && raw[0].type==="bool" && raw[0].e?.k==="bool") {
    const { name, e }=raw.shift();
    for (let i=0;i<raw.length;i++) if (raw[i].k==="if" && raw[i].c.k==="var" && raw[i].c.name===name) raw[i]={ ...raw[i], c:e };
  }
  for (const x of raw) { body.push(...tidy(x)); if (ends(body.at(-1))) break; }
  // no delay slot in between: test it directly
  if (body.length===2 && body[0].k==="let" && body[0].type==="bool" && body[1].k==="if" && body[1].c.k==="var" && body[1].c.name===body[0].name)
    body=[{ ...body[1], c:body[0].e }];
  body=body.filter((x,i) => !(x.k==="let" && x.type==="reg" && !body.slice(i+1).some(y => usesVar(y,x.name) || y.k==="raw")));
  return hasLet({ body }) ? [{ k:"block", body }] : body;
}

// ------------------------------------------------------------ writers --
class Writer {
  constructor(rust, ctx) { this.rust=rust; this.ctx=ctx; this.out=[]; this.units=new Set(); }
  line(n,s) { this.out.push(s ? "    ".repeat(n)+s : ""); }
  num(e, typed) {
    const neg=e.v<0n, v=neg ? -e.v : e.v;
    let s=(e.hex && v>9n) || v>=65536n ? "0x"+v.toString(16).toUpperCase() : v.toString();
    if (this.rust) return (neg?"-":"")+s+(typed ? "_"+e.type : "");
    const suf=e.type==="u64" ? "ull" : e.type==="u32" ? "u" : e.type==="i64" ? "ll" : "";
    if (neg && e.type==="i32" && e.v===-2147483648n) return "INT32_MIN";
    return (neg?"-":"")+s+(typed || v>0x7FFFFFFFn ? suf : "");
  }
  path(e) {
    const c=this.rust ? "c." : "c->";
    switch (e.k) {
      case "r": return c+"r["+REGS[e.i]+"]";
      case "f": return c+"f["+e.i+"]";
      case "vf": return c+"vu0.vf["+e.i+"]";
      case "vi": return c+"vu0.vi["+e.i+"]";
      case "vufield": return c+"vu0."+e.f;
      case "cf": return c+e.f;
      case "vu0": return c+"vu0";
      case "field": return this.path(e.base)+"."+e.f+"["+e.i+"]";
      case "var": return e.name;
    }
    throw Error("not a place: "+e.k);
  }
  /** text of an expression. `typed`: a plain number needs its type; `p`: the precedence around it */
  ex(e, p=0, typed=true) {
    const par=(q,s) => q<p ? "("+s+")" : s;
    switch (e.k) {
      case "num": return this.num(e,typed);
      case "bool": return String(e.v);
      case "const": return e.name;
      case "str": return this.rust ? "c"+e.v+".as_ptr()" : e.v;
      case "cpu": return "c";
      case "not": return "!"+this.ex(e.e,12);
      case "inv": return (this.rust?"!":"~")+this.ex(e.e,12);
      case "cast":
        if (!this.rust) return par(11,"("+CTYPE[e.type]+")"+this.ex(e.e,12));
        return p>0 ? "("+this.ex(e.e,12)+" as "+e.type+")" : this.ex(e.e,12)+" as "+e.type;
      case "entries": return this.rust ? "*(&raw const "+e.name+" as *const u16).add("+this.ex(e.i,12)+" as usize)" : e.name+"["+this.ex(e.i)+"]";
      case "sel": return this.rust
        ? par(0.5,"if "+this.ex(e.c)+" { "+this.ex(e.a,0)+" } else { "+this.ex(e.b,0)+" }")
        : par(0.5,this.ex(e.c,1)+" ? "+this.ex(e.a,1)+" : "+this.ex(e.b,1));
      case "call": return this.call(e);
      case "bin": return this.bin(e,p);
      default: return this.path(e);
    }
  }
  bin(e,p) {
    const q=PREC[e.op], cmp=COMPARE.has(e.op);
    const par=s => q<p || (p && !this.rust && q!==p && (q<=5||p<=5||p===8)) ? "("+s+")" : s;
    if (this.rust && "+-*".includes(e.op)) return this.ex(e.a,12)+".wrapping_"+{ "+":"add","-":"sub","*":"mul" }[e.op]+"("+this.ex(e.b,0,false)+")";
    // in Rust the other operand gives a plain number its type; in C numbers keep their suffix except in comparisons with small ones
    const bt=this.rust ? false : !(cmp && e.b.k==="num" && e.b.v>=0n && e.b.v<65536n);
    return par(this.ex(e.a,q)+" "+e.op+" "+this.ex(e.b,q+1,bt));
  }
  ref(e) { return (this.rust ? "&raw mut " : "&")+this.path(e); }
  call(e) {
    const base=e.name.replace(/<.*/,"");
    if (/^(?:m_\w+?_)?unit_[0-9A-F]+$/.test(e.name)) {
      this.units.add(e.name);
      return e.name+"(c, "+this.ex(e.args[1],0,false)+", "+this.ex(e.args[2])+")";
    }
    const native=NATIVE.has(base), want=PARAMS[base];
    if (native && base!==e.name) throw Error("template "+e.name);
    const types=[], args=e.args.map((a,i) => {
      if (i===0 && a.k==="cf" && a.f==="fcr31" && base.startsWith("fp::ee::")) { types.push("fcr"); return this.ref(a); }
      if (a.type==="reg"||a.type==="vu0") { types.push(a.type); return this.ref(a); }
      if (a.type==="cpu"||a.type==="str") { types.push(a.type); return this.ex(a); }
      const t=native ? (want ? want[i] : "u32") : a.type==="bool" ? "bool" : BITS[a.type]===64 ? "u64" : "u32";
      types.push(t);
      return this.conv(a,t,false);
    });
    let name=base.replace(/::/g,"_");
    const tpl=e.name.match(/<(.*)>/);
    if (tpl) name+="_"+tpl[1].replace(/true/g,"1").replace(/false/g,"0").replace(/[ ,]+/g,"");
    if (!native) {
      name="ps2_"+name;
      const old=this.ctx.ops.get(name);
      if (old && old.types.join()!==types.join()) throw Error(e.name+" is called in two ways");
      this.ctx.ops.set(name,{ types, ret:e.type, cpp:e.name });
    }
    return name+"("+args.join(", ")+")";
  }
  /** e as type t where the language would not convert by itself (Rust), or silently (C) */
  conv(e,t,typed=true) {
    if (t==="bool") return this.ex(truth(e));
    if (e.type===t) return this.ex(e,0,typed && e.k==="num" ? !this.rust && typed : true).replace(/^$/,"0");
    if (e.k==="num") return this.num(castTo(e,t), false);
    if (!this.rust) return this.ex(e);
    if (e.k==="bool") return e.v ? "1" : "0";
    if (e.k==="sel" && e.a.k==="num" && e.b.k==="num") return this.ex({ ...e, a:castTo(e.a,t), b:castTo(e.b,t), type:t });
    return this.ex(e,12)+" as "+t;
  }
  goto(n,l) {
    if (!this.rust) return this.line(n,"goto L_"+l+";");
    if (!this.ctx.local.has(l)) return this.line(n,"return goto("+this.ctx.id(l)+"); // L_"+l);
    this.line(n,"entry = "+this.ctx.id(l)+"; // L_"+l);
    this.line(n,"continue;");
  }
  comment(unit,entry) { const a=this.ctx.target(unit,entry); return a ? " "+(this.rust?"// ":"/* ")+a+(this.rust?"":" */") : ""; }
  stmts(n,list) { for (const s of list) this.st(n,s); }
  st(n,s) {
    const R=this.rust;
    switch (s.k) {
      case "block": this.line(n,"{"); this.stmts(n+1,s.body); this.line(n,"}"); return;
      case "if": {
        const c=this.ex(s.c), body=s.a.k==="block" ? s.a.body : [s.a], other=s.b ? (s.b.k==="block" ? s.b.body : [s.b]) : null;
        if (!R && body.length===1 && !other && (body[0].k==="goto"||body[0].k==="return")) return this.line(n,"if ("+c+") "+(body[0].k==="goto" ? "goto L_"+body[0].l+";" : "return;"));
        this.line(n,R ? "if "+c+" {" : "if ("+c+") {");
        this.stmts(n+1,body);
        if (other) { this.line(n,"} else {"); this.stmts(n+1,other); }
        this.line(n,"}");
        return;
      }
      case "goto": return this.goto(n,s.l);
      case "redispatch": return this.line(n,R ? "return goto(entry);" : "goto dispatch_entry;");
      case "return": return this.line(n,R ? "return 0;" : "return;");
      case "tail": {
        const entry=this.ex(s.entry,0,false);
        const note=s.name==="dispatch" || s.entry.k!=="num" ? "" : this.comment(s.name,Number(s.entry.v));
        if (s.name==="dispatch") this.ctx.ops.set("ps2_dispatch",{ types:["cpu","u32","u32"], ret:"void", cpp:"dispatch" });
        else this.units.add(s.name);
        const name=s.name==="dispatch" ? "ps2_dispatch" : s.name;
        return this.line(n,R ? "return tail("+(s.name==="dispatch" ? "DISPATCH" : s.name.toUpperCase())+", "+entry+");"+note : "TAIL return "+name+"(c, "+entry+", depth);"+note);
      }
      case "let":
        if (s.type==="reg") return this.line(n,R ? "let mut "+s.name+" = Reg128 { d: [0; 2] };" : "Reg128 "+s.name+";");
        return this.line(n,R ? "let "+s.name+": "+s.type+" = "+this.conv(s.e,s.type)+";" : "const "+CTYPE[s.type]+" "+s.name+" = "+this.conv(s.e,s.type,false)+";");
      case "set": {
        const to=this.path(s.to);
        if (s.to.type==="reg") return this.line(n,to+" = "+this.path(s.v)+";");
        if (s.op==="+"||s.op==="-") if (s.to.type==="i32" && s.v.k==="num") return this.line(n,to+" "+s.op+"= "+this.num(s.v,false)+";");
        const v=s.op ? binary(s.op,s.to,s.v) : s.v;
        // (uint64_t)(int32_t)x and friends: the conversion chain is spelled out, the last step is the assignment's own
        return this.line(n,to+" = "+this.conv(v,s.to.type,false)+";");
      }
      case "do": {
        const u=/unit_[0-9A-F]+$/.test(s.e.name) && s.e.args[1].k==="num" ? this.comment(s.e.name,Number(s.e.args[1].v)) : "";
        return this.line(n,this.ex(s.e)+";"+u);
      }
      case "raw": {
        let i=this.ctx.raw.indexOf(s.text);
        if (i<0) i=this.ctx.raw.push(s.text)-1;
        this.line(n,(R?"// ":"/* ")+s.text.replace(/\*\//g,"* /").replace(/\s+/g," ")+(R?"":" */"));
        return this.line(n,"ps2_special_"+i+"(c);");
      }
    }
    throw Error("statement "+s.k);
  }
}

// --------------------------------------------------------------- units --
const HEAD=/^void ((?:m_\w+?_)?unit_([0-9A-F]+))\(Cpu &c, std::uint32_t entry, std::uint32_t depth\) \{/m;
/** the parts of a unit file: name, entry numbers, table, labels with their code */
function readUnit(file, text) {
  const head=text.match(HEAD);
  if (!head) throw Error("not a unit this Studio knows");
  const table=text.match(/const std::uint16_t (\w*entries_\w+)\[(\d+)\] = \{([\d,\s]*)\};/);
  if (!table) throw Error("no entry table");
  const entries=new Map(); let max=0;
  for (const m of text.matchAll(/case (\d+)u: goto L_([0-9A-F]{8});/g)) { if (!entries.has(m[2])) entries.set(m[2],+m[1]); max=Math.max(max,+m[1]); }
  const byId=new Map([...text.matchAll(/case (\d+)u: goto L_([0-9A-F]{8});/g)].map(m => [+m[1],m[2]]));
  const prog=file.match(/^m_(prog_\w+)_unit_[0-9A-F]+\.cpp$/)?.[1];
  // a program the disc's loader starts sits at a fixed address like the boot program; other modules have offsets
  return { file, text, name:head[1], module:file.startsWith("m_"), space:prog || (file.startsWith("m_") ? file.slice(2).replace(/_unit_.*/,"") : ""), bodyAt:head.index+head[0].length, table, entries, byId, max };
}

function convertUnit(u, rust, ctx) {
  const { text }=u;
  const bad=text.match(/default: bad_entry\(c, ([^;]*)\); return;\s*\}/);
  if (!bad) throw Error("no bad_entry line");
  const start=bad.index+bad[0].length, end=text.lastIndexOf("\n}\n\n}");
  if (end<start) throw Error("no end of the unit");
  const labels=[...text.slice(start,end).matchAll(/^L_([0-9A-F]{8}):/gm)];
  if (!labels.length) throw Error("no code");
  const ids=new Map(u.entries); let next=u.max;
  for (const [,l] of labels) if (!ids.has(l)) ids.set(l,++next);
  ctx.id=l => { if (!ids.has(l)) throw Error("missing label L_"+l); return ids.get(l); };
  const blocks=labels.map((l,i) => {
    const code=text.slice(start+l.index+l[0].length, i+1<labels.length ? start+labels[i+1].index : end);
    const parser=new Parser(code,u.table[1]), list=[];
    try { while (parser.cur.t!=="end") { list.push(...tidy(parser.stmt())); if (ends(list.at(-1))) { while (parser.cur.t!=="end") parser.stmt(); } } }
    catch (e) { throw Error(e.message+" (L_"+l[1]+")"); }
    ctx.stats.statements+=list.length;
    return { l:l[1], list };
  });
  ctx.stats.blocks+=blocks.length;
  const used=new Set();
  const see=s => { if (!s||typeof s!=="object") return; if (Array.isArray(s)) return s.forEach(see); if (s.k==="goto") used.add(s.l); for (const v of Object.values(s)) if (typeof v==="object") see(v); };
  blocks.forEach(b => see(b.list));

  const w=new Writer(rust,ctx), badArg=w.ex(new Parser(bad[1],"").expr(),0,false);
  ctx.ops.set("ps2_bad_entry",{ types:["cpu","u32"], ret:"void", cpp:"bad_entry" });
  const starts=l => !!ctx.nameOf(u,l) || ctx.called.has(u.space+":"+l);
  const title=(n,l) => {
    const name=ctx.nameOf(u,l);
    if (!starts(l)) return;
    w.line(0,""); w.line(n,(rust?"// ":"/* ")+"---- "+(name||"function")+" @ 0x"+l+" ----"+(rust?"":" */"));
  };
  const usesB=/\bB\b/.test(text.slice(start,end))||/\bB\b/.test(bad[1]);
  if (rust) {
    // one Rust function per PS2 function: easier to read, and rustc's checks slow down sharply on one huge function
    const groups=[];
    blocks.forEach((b,i) => { if (!i || starts(b.l)) groups.push([]); groups.at(-1).push(b); });
    const label=g => { const l=g[0].l, a=ctx.nameOf(u,l); return (a.replace(/[^A-Za-z0-9_]/g,"_").replace(/^(?=\d)/,"_") || "fn").slice(0,80)+"_"+l; };
    w.line(0,"#[no_mangle]");
    w.line(0,'pub unsafe extern "C" fn run_'+u.name+"(c: &mut Cpu, mut entry: u32, depth: u32) -> u64 {");
    if (usesB) w.line(1,"let B = c.base;");
    w.line(1,"loop {"); w.line(2,"let next = match entry {");
    for (const g of groups) w.line(3,g.map(b => ids.get(b.l)).join(" | ")+" => "+label(g)+"(c, entry, depth"+(usesB?", B":"")+"),");
    w.line(3,"_ => {"); w.line(4,"ps2_bad_entry(c, "+badArg+");"); w.line(4,"0"); w.line(3,"}");
    w.line(2,"};");
    w.line(2,"if next == 0 || next >> 32 != 0 {"); w.line(3,"return next; // done, or on to another unit"); w.line(2,"}");
    w.line(2,"entry = next as u32;"); w.line(1,"}"); w.line(0,"}");
    groups.forEach((g,n) => {
      ctx.local=new Set(g.map(b => b.l));
      title(0,g[0].l); if (w.out.at(-1).slice(0,2)!=="//") w.line(0,"");
      w.line(0,"unsafe fn "+label(g)+"(c: &mut Cpu, mut entry: u32, depth: u32"+(usesB?", B: u32":"")+") -> u64 {");
      w.line(1,"loop {"); w.line(2,"match entry {");
      g.forEach((b,i) => {
        if (starts(b.l)) ctx.functions.push({ u, l:b.l, line:w.out.length+1 });
        w.line(3,ids.get(b.l)+" => { // L_"+b.l);
        w.stmts(4,b.list);
        if (!ends(b.list.at(-1))) { const next=g[i+1] || groups[n+1]?.[0]; if (next) w.goto(4,next.l); else w.line(4,"return 0;"); }
        w.line(3,"}");
      });
      w.line(3,"_ => return 0,"); w.line(2,"}"); w.line(1,"}"); w.line(0,"}");
    });
  } else {
    if (text.includes("entry = "+u.table[1]+"[")) { w.line(0,"extern const uint16_t "+u.table[1]+"["+u.table[2]+"];"); w.line(0,""); }
    w.line(0,"void "+u.name+"(Cpu *c, uint32_t entry, uint32_t depth) {");
    if (usesB) w.line(1,"const uint32_t B = c->base;");
    if (/goto dispatch_entry;/.test(text)) w.line(0,"dispatch_entry:");
    w.line(1,"switch (entry) {");
    let row=[];
    for (const [l,id] of u.byIdList()) { row.push("case "+id+": goto L_"+l+";"); if (row.length===4) { w.line(1,row.join(" ")); row=[]; } }
    if (row.length) w.line(1,row.join(" "));
    w.line(1,"default: ps2_bad_entry(c, "+badArg+"); return;"); w.line(1,"}");
    for (const b of blocks) {
      title(0,b.l);
      if (starts(b.l)) ctx.functions.push({ u, l:b.l, line:w.out.length+1 });
      w.line(0,"L_"+b.l+":;");
      w.stmts(1,b.list);
    }
    w.line(0,"}");
  }
  // the table the dispatcher uses to find a block by its address
  const [,tname,size,values]=u.table, v=values.match(/\d+/g)||[];
  w.line(0,""); w.line(0,"// where each address of this unit enters (0: nowhere). Made by the translator, not for editing.");
  if (rust) { w.line(0,"#[no_mangle]"); w.line(0,"pub static "+tname+": [u16; "+size+"] = ["); }
  else w.line(0,"const uint16_t "+tname+"["+size+"] = {");
  for (let i=0;i<v.length;i+=64) w.line(0,v.slice(i,i+64).join(",")+",");
  for (let i=v.length;rust && i<+size;i+=64) w.line(0,Array(Math.min(64,size-i)).fill(0).join(",")+",");
  w.line(0,rust?"];":"};");

  const range=u.module && !u.space.startsWith("prog_") ? "module offset" : "PS2 address";
  const first=labels[0][1], last=labels.at(-1)[1];
  const top=rust ? ["// "+u.name+": the game's code from "+range+" 0x"+first+" to 0x"+last+".",
      "#![no_std]","#![allow(non_snake_case, non_upper_case_globals, dead_code, unused_variables, unused_assignments, unreachable_code, unused_parens, unused_mut, unused_comparisons, improper_ctypes, static_mut_refs)]",
      "include!(\"ee.rs\");","include!(\"ee_ops.rs\");","include!(\"ee_units.rs\");",""]
    : ["/* "+u.name+": the game's code from "+range+" 0x"+first+" to 0x"+last+". */",'#include "ee.h"','#include "ee_ops.h"','#include "ee_units.h"',""];
  return { top, body:w.out };
}

/** checks and declarations shared by every unit: ee_ops.* (runtime services) and ee_units.* */
function writeShared(dir, rust, ctx, units) {
  const ops=[...ctx.ops].sort((a,b) => a[0]<b[0] ? -1 : 1);
  const cpp=["// PS2 Recomp Studio: the PS2 runtime's services under plain C names, for the "+(rust?"Rust":"C")+" units. Made by the translator.",
    '#include "units.hpp"',"#include <cstddef>","","using namespace ps2;","",
    "// ee.h and ee.rs describe the processor again: this stops the build if the engine's own layout changed",
    'static_assert(sizeof(Cpu) == 1456 && offsetof(Cpu, hi) == 512 && offsetof(Cpu, sa) == 544 && offsetof(Cpu, pc) == 548 && offsetof(Cpu, budget) == 552 && offsetof(Cpu, base) == 556 && offsetof(Cpu, f) == 560 && offsetof(Cpu, facc) == 688 && offsetof(Cpu, fcr31) == 692 && offsetof(Cpu, vu0) == 704 && offsetof(Cpu, cop0) == 1312 && offsetof(Cpu, pcr_at) == 1448, "the engine changed its processor layout: this Studio cannot build C or Rust source with it");',
    'static_assert(offsetof(Vu0Regs, acc) == 512 && offsetof(Vu0Regs, vi) == 528 && offsetof(Vu0Regs, q) == 560 && offsetof(Vu0Regs, tpc) == 592, "the engine changed its vector unit layout");',
    'static_assert(kMaxDepth == 192 && kUnwind == 1 && kFpuCondition == 1u << 23 && kRamSize == 32u << 20 && kScratchpadBase == 0x70000000u, "the engine changed its constants");',
    "",'extern "C" {',
    "std::uint8_t ps2_slow_ld8(std::uint32_t a) { return slow_ld8(a); }","std::uint16_t ps2_slow_ld16(std::uint32_t a) { return slow_ld16(a); }",
    "std::uint32_t ps2_slow_ld32(std::uint32_t a) { return slow_ld32(a); }","std::uint64_t ps2_slow_ld64(std::uint32_t a) { return slow_ld64(a); }",
    "void ps2_slow_ld128(std::uint32_t a, Reg128 *out) { slow_ld128(a, *out); }",
    "void ps2_st8_other(std::uint32_t a, std::uint8_t v) { st8_other(a, v); }","void ps2_st16_other(std::uint32_t a, std::uint16_t v) { st16_other(a, v); }",
    "void ps2_st32_other(std::uint32_t a, std::uint32_t v) { st32_other(a, v); }","void ps2_st64_other(std::uint32_t a, std::uint64_t v) { st64_other(a, v); }",
    "void ps2_st128_other(std::uint32_t a, const Reg128 *v) { st128_other(a, *v); }",""];
  const h=["/* services of the PS2 runtime used by this game. Made by the translator. */","#ifndef PS2_STUDIO_OPS_H","#define PS2_STUDIO_OPS_H",'#include "ee.h"'];
  const rs=["// services of the PS2 runtime used by this game. Made by the translator.",'extern "C" {'];
  for (const [name,o] of ops) {
    const ctype=t => ({ reg:"Reg128 *", vu0:"Vu0Regs *", cpu:"Cpu *", str:"const char *" })[t] || CTYPE[t]+" ";
    const cps=o.types.map((t,i) => (BITS[t]>1 ? "std::" : "")+ctype(t)+"a"+i).join(", ");
    const pass=o.types.map((t,i) => (t==="reg"||t==="vu0"||t==="cpu"||t==="fcr" ? "*" : "")+"a"+i).join(", ");
    const r=o.ret==="void"||o.ret==="bool" ? o.ret : "std::"+CTYPE[o.ret];
    cpp.push(name==="ps2_dispatch" ? `void ps2_dispatch(Cpu &a0, std::uint32_t a1, std::uint32_t a2) { [[clang::musttail]] return dispatch(a0, a1, a2); }`
      : `${r} ${name}(${cps}) { ${o.ret==="void"?"":"return "}ps2::${o.cpp}(${pass}); }`);
    h.push(`${CTYPE[o.ret]} ${name}(${o.types.map(t => CTYPE[t]).join(", ")});`);
    rs.push(`    fn ${name}(${o.types.map((t,i) => "a"+i+": "+(RTYPE[t]||t)).join(", ")})${o.ret==="void"?"":" -> "+o.ret};`);
  }
  ctx.raw.forEach((t,i) => {
    cpp.push(`void ps2_special_${i}(Cpu *p) { auto &c = *p; ${t} }`);
    h.push(`void ps2_special_${i}(Cpu*);`); rs.push(`    fn ps2_special_${i}(c: &mut Cpu);`);
  });
  cpp.push("}"); h.push("#endif"); rs.push("}");
  const names=units.map(u => u.name);
  if (rust) {
    // Rust has no guaranteed tail calls: a unit returns where to go next, and these small functions make the jump
    cpp.push("","// A Rust unit returns 0 (done) or the unit and entry to go on with; the jump is made here without growing the stack.",
      "using Unit = void (*)(Cpu &, std::uint32_t, std::uint32_t);",'extern "C" {',...names.map(n => `std::uint64_t run_${n}(Cpu &c, std::uint32_t entry, std::uint32_t depth);`),"}",
      "static void to_dispatch(Cpu &c, std::uint32_t entry, std::uint32_t depth) { [[clang::musttail]] return dispatch(c, entry, depth); }",
      "static constexpr Unit kNext[] = {nullptr, to_dispatch, "+names.map(n => "gen::"+n).join(", ")+"};",
      "#define RUST_UNIT(name) extern \"C\" void gen::name(Cpu &c, std::uint32_t entry, std::uint32_t depth) { \\",
      "    const std::uint64_t next = run_##name(c, entry, depth); \\",
      "    if (next) [[clang::musttail]] return kNext[next >> 32](c, static_cast<std::uint32_t>(next), depth); }",
      ...names.map(n => "RUST_UNIT("+n+")"));
    fs.writeFileSync(path.join(dir,"ee_units.rs"),["// every unit of the game. Made by the translator.","const DISPATCH: u32 = 1;",...names.map((n,i) => `const ${n.toUpperCase()}: u32 = ${i+2};`),
      'extern "C" {',...names.map(n => `    fn ${n}(c: &mut Cpu, entry: u32, depth: u32);`),"}",""].join("\n"));
    fs.writeFileSync(path.join(dir,"ee_ops.rs"),rs.join("\n")+"\n");
  } else {
    fs.writeFileSync(path.join(dir,"ee_units.h"),["/* every unit of the game. Made by the translator. */","#ifndef PS2_STUDIO_UNITS_H","#define PS2_STUDIO_UNITS_H",'#include "ee.h"',
      ...names.map(n => `void ${n}(Cpu *c, uint32_t entry, uint32_t depth);`),"#endif",""].join("\n"));
    fs.writeFileSync(path.join(dir,"ee_ops.h"),h.join("\n")+"\n");
  }
  fs.writeFileSync(path.join(dir,"ee_ops.cpp"),cpp.join("\n")+"\n");
  fs.copyFileSync(path.join(HERE,"ee",rust?"ee.rs":"ee.h"),path.join(dir,rust?"ee.rs":"ee.h"));
  // the units are C functions now; table.cpp keeps finding them through units.hpp
  const hpp=path.join(dir,"units.hpp");
  fs.writeFileSync(hpp,fs.readFileSync(hpp,"utf8").replace(/^void ((?:m_\w+?_)?unit_[0-9A-F]+\()/gm,'extern "C" void $1').replace(/^extern const std::uint16_t /gm,'extern "C" const std::uint16_t '));
}

const CALL_PC=/\b((?:m_\w+?_)?unit_[0-9A-F]+)\(c, (\d+)u, depth \+ 1u\)/g;

/** translates the units in `dir` in place. names: { "": [[address, name], ...], prog_NAME: [...] }, the boot program's and those of
 *  programs it starts. Returns { stats, functions: [{ program, address, at: "file:line", name }] } */
export function translate(dir, lang, names) {
  const rust=lang==="rust";
  const files=fs.readdirSync(dir).filter(f => /^(?:m_\w+?_)?unit_[0-9A-F]+\.cpp$/.test(f)).sort();
  const units=files.map(f => { try { return readUnit(f,fs.readFileSync(path.join(dir,f),"utf8")); } catch (e) { throw Error(f+": "+e.message); } });
  if (!units.length) throw Error("No translated R5900 code to export.");
  const byName=new Map(units.map(u => [u.name,u])), called=new Set();
  const maps=new Map(Object.entries(names||{}).map(([k,v]) => [k,new Map(v)]));
  const nameOf=(u,l) => maps.get(u.space)?.get(parseInt(l,16)) || "";
  for (const u of units) {
    u.byIdList=() => [...u.byId].map(([id,l]) => [l,id]);
    for (const m of u.text.matchAll(CALL_PC)) { const t=byName.get(m[1]), l=t?.byId.get(+m[2]); if (l) called.add(t.space+":"+l); }
  }
  const stats={ units:units.length, blocks:0, statements:0, services:0, special:0 };
  const ctx={ nameOf, called, ops:new Map(), raw:[], stats, functions:[],
    target:(unit,id) => { const t=byName.get(unit), l=t?.byId.get(id); return l ? nameOf(t,l) || "L_"+l : ""; } };
  const index=list => list.map(f => ({ program:f.u.space, address:parseInt(f.l,16), at:f.at, name:nameOf(f.u,f.l) }))
    .sort((a,b) => a.program<b.program ? -1 : a.program>b.program ? 1 : a.address-b.address);
  if (lang==="cpp") {
    // the engine's own C++, with names next to the labels
    const list=[];
    for (const u of units) {
      const lines=u.text.split("\n");
      lines.forEach((s,i) => {
        const m=s.match(/^L_([0-9A-F]{8}):$/); if (!m) return;
        stats.blocks++;
        const n=nameOf(u,m[1]);
        if (n) lines[i]=s+" // ---- "+n+" ----";
        if (n || called.has(u.space+":"+m[1])) list.push({ u, l:m[1], at:u.file+":"+(i+1) });
      });
      fs.writeFileSync(path.join(dir,u.file),lines.join("\n"));
    }
    return { stats, functions:index(list) };
  }
  const ext=rust?".rs":".c", tops=new Map();
  for (const u of units) {
    let r;
    try { r=convertUnit(u,rust,ctx); } catch (e) { throw Error(u.file+": "+e.message); }
    tops.set(u.name,r.top.length);
    fs.writeFileSync(path.join(dir,u.name+ext),[...r.top,...r.body,""].join("\n"));
    fs.rmSync(path.join(dir,u.file));
    u.text="";
  }
  for (const f of ctx.functions) f.at=f.u.name+ext+":"+(f.line+tops.get(f.u.name));
  stats.services=ctx.ops.size; stats.special=ctx.raw.length;
  writeShared(dir,rust,ctx,units);
  return { stats, functions:index(ctx.functions) };
}

if (process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const [dir,lang,namesFile,resultFile]=process.argv.slice(2);
  try {
    const r=translate(dir,lang,JSON.parse(fs.readFileSync(namesFile,"utf8")));
    fs.writeFileSync(resultFile,JSON.stringify(r));
  } catch (e) { console.error("The source could not be exported: "+(e.message||e)); process.exit(1); }
}
