// PS2 Recomp Studio: the Emotion Engine (R5900) for the exported Rust source.
// `c` is the processor. c.r[A0].w[0] is the low 32 bits of register a0, .d[0] the low 64 bits, .sd[0] the same signed.
// ld8..ld128 and st8..st128 read and write PS2 memory. ps2_*() are services of the PS2 runtime (ee_ops.rs).
// ee_ops.cpp checks at compile time that this layout is the runtime's.

#[repr(C, align(16))]
#[derive(Clone, Copy)]
pub union Reg128 {
    pub d: [u64; 2],
    pub sd: [i64; 2],
    pub w: [u32; 4],
    pub sw: [i32; 4],
    pub h: [u16; 8],
    pub sh: [i16; 8],
    pub b: [u8; 16],
    pub sb: [i8; 16],
    pub f: [f32; 4],
}

#[repr(C)]
pub struct Vu0Regs {
    pub vf: [Reg128; 32],
    pub acc: Reg128,
    pub vi: [u16; 16],
    pub q: u32,
    pub p: u32,
    pub i: u32,
    pub r: u32,
    pub mac: u32,
    pub status: u32,
    pub clip: u32,
    pub cmsar0: u32,
    pub tpc: u32,
}

#[repr(C)]
pub struct Cpu {
    pub r: [Reg128; 32], // the general registers, 128 bits each
    pub hi: Reg128,
    pub lo: Reg128,
    pub sa: u32,
    pub pc: u32,
    pub budget: i32, // cycles left before the next interrupt check
    pub base: u32,   // where a relocatable module is loaded
    pub f: [u32; 32], // the float registers, as bits
    pub facc: u32,
    pub fcr31: u32,
    pub vu0: Vu0Regs,
    pub cop0: [u32; 32],
    pub pcr: [u32; 2],
    pub pcr_at: u64,
}

// MIPS register names
pub const ZERO: usize = 0;
pub const AT: usize = 1;
pub const V0: usize = 2;
pub const V1: usize = 3;
pub const A0: usize = 4;
pub const A1: usize = 5;
pub const A2: usize = 6;
pub const A3: usize = 7;
pub const T0: usize = 8;
pub const T1: usize = 9;
pub const T2: usize = 10;
pub const T3: usize = 11;
pub const T4: usize = 12;
pub const T5: usize = 13;
pub const T6: usize = 14;
pub const T7: usize = 15;
pub const S0: usize = 16;
pub const S1: usize = 17;
pub const S2: usize = 18;
pub const S3: usize = 19;
pub const S4: usize = 20;
pub const S5: usize = 21;
pub const S6: usize = 22;
pub const S7: usize = 23;
pub const T8: usize = 24;
pub const T9: usize = 25;
pub const K0: usize = 26;
pub const K1: usize = 27;
pub const GP: usize = 28;
pub const SP: usize = 29;
pub const FP: usize = 30;
pub const RA: usize = 31;

#[allow(non_upper_case_globals)]
pub const kMaxDepth: u32 = 192;
#[allow(non_upper_case_globals)]
pub const kUnwind: u32 = 1;
#[allow(non_upper_case_globals)]
pub const kFpuCondition: u32 = 1 << 23;
#[allow(non_upper_case_globals)]
pub const kSign: u32 = 0x8000_0000;
#[allow(non_upper_case_globals)]
pub const kAbs: u32 = 0x7FFF_FFFF;

/// Leave this unit for another one (or the dispatcher) without growing the stack: `return tail(UNIT_0011, 7)`.
#[inline(always)]
pub const fn tail(unit: u32, entry: u32) -> u64 {
    ((unit as u64) << 32) | entry as u64
}

/// Go on at another block of this unit: `return goto(155)`.
#[inline(always)]
pub const fn goto(entry: u32) -> u64 {
    entry as u64
}

extern "C" {
    #[link_name = "_ZN3ps25g_ramE"]
    static mut G_RAM: [u8; 0];
    #[link_name = "_ZN3ps25g_sprE"]
    static mut G_SPR: [u8; 0];
    #[link_name = "_ZN3ps215g_store_ram_endE"]
    static G_STORE_RAM_END: u32;
    // memory that is not plain RAM: devices, mirrors, the write watch
    fn ps2_slow_ld8(a: u32) -> u8;
    fn ps2_slow_ld16(a: u32) -> u16;
    fn ps2_slow_ld32(a: u32) -> u32;
    fn ps2_slow_ld64(a: u32) -> u64;
    fn ps2_slow_ld128(a: u32, out: *mut Reg128);
    fn ps2_st8_other(a: u32, v: u8);
    fn ps2_st16_other(a: u32, v: u16);
    fn ps2_st32_other(a: u32, v: u32);
    fn ps2_st64_other(a: u32, v: u64);
    fn ps2_st128_other(a: u32, v: *const Reg128);
}

// ---- memory ----
#[inline(always)]
unsafe fn fast(a: u32) -> *mut u8 {
    if a < (32 << 20) {
        (&raw mut G_RAM as *mut u8).add(a as usize)
    } else if (a >> 14) == (0x7000_0000 >> 14) {
        (&raw mut G_SPR as *mut u8).add((a & 0x3FFF) as usize)
    } else {
        core::ptr::null_mut()
    }
}
macro_rules! load {
    ($name:ident, $slow:ident, $t:ty) => {
        #[inline(always)]
        pub unsafe fn $name(a: u32) -> $t {
            let p = fast(a);
            if !p.is_null() { (p as *const $t).read_unaligned() } else { $slow(a) }
        }
    };
}
load!(ld8, ps2_slow_ld8, u8);
load!(ld16, ps2_slow_ld16, u16);
load!(ld32, ps2_slow_ld32, u32);
load!(ld64, ps2_slow_ld64, u64);
#[inline(always)]
pub unsafe fn ld128(a: u32, out: *mut Reg128) {
    let p = fast(a);
    if !p.is_null() { *out = (p as *const Reg128).read_unaligned() } else { ps2_slow_ld128(a, out) }
}
macro_rules! store {
    ($name:ident, $slow:ident, $t:ty) => {
        #[inline(always)]
        pub unsafe fn $name(a: u32, v: $t) {
            if a < G_STORE_RAM_END { ((&raw mut G_RAM as *mut u8).add(a as usize) as *mut $t).write_unaligned(v) } else { $slow(a, v) }
        }
    };
}
store!(st8, ps2_st8_other, u8);
store!(st16, ps2_st16_other, u16);
store!(st32, ps2_st32_other, u32);
store!(st64, ps2_st64_other, u64);
#[inline(always)]
pub unsafe fn st128(a: u32, v: *const Reg128) {
    if a < G_STORE_RAM_END { ((&raw mut G_RAM as *mut u8).add(a as usize) as *mut Reg128).write_unaligned(*v) } else { ps2_st128_other(a, v) }
}

/// a 32-bit result, sign extended into the register like the R5900 does
#[inline(always)]
pub unsafe fn set32(r: *mut Reg128, v: u32) {
    (*r).sd[0] = v as i32 as i64;
}
#[inline(always)]
pub unsafe fn set64(r: *mut Reg128, v: u64) {
    (*r).d[0] = v;
}

// unaligned loads and stores
#[inline(always)]
fn mask_below(bits: u32) -> u64 {
    if bits >= 64 { !0 } else { (1u64 << bits) - 1 }
}
#[inline(always)]
pub unsafe fn lwl(rt: *mut Reg128, a: u32) {
    let s = (3 - (a & 3)) * 8;
    let m = ld32(a & !3);
    set32(rt, (m << s) | ((*rt).w[0] & mask_below(s) as u32));
}
#[inline(always)]
pub unsafe fn lwr(rt: *mut Reg128, a: u32) {
    let s = (a & 3) * 8;
    let m = ld32(a & !3);
    let v = (m >> s) | ((*rt).w[0] & !(mask_below(32 - s) as u32));
    if s == 0 { set32(rt, v) } else { (*rt).w[0] = v }
}
#[inline(always)]
pub unsafe fn ldl(rt: *mut Reg128, a: u32) {
    let s = (7 - (a & 7)) * 8;
    let m = ld64(a & !7);
    (*rt).d[0] = (m << s) | ((*rt).d[0] & mask_below(s));
}
#[inline(always)]
pub unsafe fn ldr(rt: *mut Reg128, a: u32) {
    let s = (a & 7) * 8;
    let m = ld64(a & !7);
    (*rt).d[0] = (m >> s) | ((*rt).d[0] & !mask_below(64 - s));
}
#[inline(always)]
pub unsafe fn swl(rt: *const Reg128, a: u32) {
    let s = (3 - (a & 3)) * 8;
    let m = ld32(a & !3);
    st32(a & !3, ((*rt).w[0] >> s) | (m & !(mask_below(32 - s) as u32)));
}
#[inline(always)]
pub unsafe fn swr(rt: *const Reg128, a: u32) {
    let s = (a & 3) * 8;
    let m = ld32(a & !3);
    st32(a & !3, ((*rt).w[0] << s) | (m & mask_below(s) as u32));
}
#[inline(always)]
pub unsafe fn sdl(rt: *const Reg128, a: u32) {
    let s = (7 - (a & 7)) * 8;
    let m = ld64(a & !7);
    st64(a & !7, ((*rt).d[0] >> s) | (m & !mask_below(64 - s)));
}
#[inline(always)]
pub unsafe fn sdr(rt: *const Reg128, a: u32) {
    let s = (a & 7) * 8;
    let m = ld64(a & !7);
    st64(a & !7, ((*rt).d[0] << s) | (m & mask_below(s)));
}

// ---- floats: the PS2's own arithmetic (no NaN, no infinity, truncating), on the bits of the numbers ----
#[derive(Clone, Copy)]
pub struct FpValue {
    sign: u32,
    e: i32,
    m: u32,
}
#[inline(always)]
fn exponent(x: u32) -> u32 {
    (x >> 23) & 0xFF
}
#[inline(always)]
fn flush(x: u32) -> u32 {
    if exponent(x) != 0 { x } else { x & kSign }
}
#[inline(always)]
pub fn fp_key(x: u32) -> i32 {
    let x = flush(x);
    let m = (x & kAbs) as i32;
    if x & kSign != 0 { -m } else { m }
}
#[inline(always)]
pub fn fp_max(a: u32, b: u32) -> u32 {
    let (x, y) = (a as i32, b as i32);
    if x < 0 && y < 0 { if x < y { a } else { b } } else if x > y { a } else { b }
}
#[inline(always)]
pub fn fp_min(a: u32, b: u32) -> u32 {
    let (x, y) = (a as i32, b as i32);
    if x < 0 && y < 0 { if x > y { a } else { b } } else if x < y { a } else { b }
}
#[inline(always)]
fn unpack(x: u32) -> FpValue {
    let e = exponent(x);
    FpValue { sign: x & kSign, e: e as i32, m: if e != 0 { (x & 0x7F_FFFF) | 0x80_0000 } else { 0 } }
}
#[inline(always)]
unsafe fn pack(fcr: *mut u32, v: FpValue) -> u32 {
    if v.m == 0 || v.e <= 0 {
        return v.sign;
    }
    if v.e > 255 {
        *fcr |= 0x8010;
        return v.sign | kAbs;
    }
    v.sign | ((v.e as u32) << 23) | (v.m & 0x7F_FFFF)
}
#[inline(always)]
fn add_value(a: FpValue, b: FpValue) -> FpValue {
    if b.m == 0 {
        return if a.m != 0 { a } else { FpValue { sign: a.sign & b.sign, e: 0, m: 0 } };
    }
    if a.m == 0 {
        return b;
    }
    let (a, b) = if b.e > a.e || (b.e == a.e && b.m > a.m) { (b, a) } else { (a, b) };
    let mut e = a.e;
    let diff = a.e - b.e;
    let mut ma = a.m << 1;
    let mb = if diff > 25 { 0 } else { (b.m << 1) >> diff };
    if a.sign != b.sign {
        ma = ma.wrapping_sub(mb);
        if ma == 0 {
            return FpValue { sign: 0, e: 0, m: 0 };
        }
        let shift = ma.leading_zeros() as i32 - 7;
        ma <<= shift;
        e -= shift;
    } else {
        ma += mb;
        if ma & 0x200_0000 != 0 {
            ma >>= 1;
            e += 1;
        }
    }
    FpValue { sign: a.sign, e, m: ma >> 1 }
}
#[inline(always)]
fn mul_value(a: u32, b: u32) -> FpValue {
    let (x, y) = (unpack(a), unpack(b));
    let sign = x.sign ^ y.sign;
    if x.m == 0 || y.m == 0 {
        return FpValue { sign, e: 0, m: 0 };
    }
    let mut p = x.m as u64 * y.m as u64 - ((y.m >> 1) & 1) as u64;
    let mut e = x.e + y.e - 127;
    if p >> 47 != 0 {
        p >>= 24;
        e += 1;
    } else {
        p >>= 23;
    }
    FpValue { sign, e, m: p as u32 }
}
#[inline(always)]
fn negated(v: FpValue) -> FpValue {
    FpValue { sign: v.sign ^ kSign, ..v }
}
#[inline(always)]
pub unsafe fn fp_ee_add(fcr: *mut u32, a: u32, b: u32) -> u32 {
    pack(fcr, add_value(unpack(a), unpack(b)))
}
#[inline(always)]
pub unsafe fn fp_ee_sub(fcr: *mut u32, a: u32, b: u32) -> u32 {
    pack(fcr, add_value(unpack(a), negated(unpack(b))))
}
#[inline(always)]
pub unsafe fn fp_ee_mul(fcr: *mut u32, a: u32, b: u32) -> u32 {
    pack(fcr, mul_value(a, b))
}
#[inline(always)]
pub unsafe fn fp_ee_madd(fcr: *mut u32, acc: u32, a: u32, b: u32) -> u32 {
    pack(fcr, add_value(unpack(acc), mul_value(a, b)))
}
#[inline(always)]
pub unsafe fn fp_ee_msub(fcr: *mut u32, acc: u32, a: u32, b: u32) -> u32 {
    pack(fcr, add_value(unpack(acc), negated(mul_value(a, b))))
}
#[inline(always)]
pub unsafe fn fp_ee_div(fcr: *mut u32, a: u32, b: u32) -> u32 {
    let (a, b) = (flush(a), flush(b));
    let sign = (a ^ b) & kSign;
    if b & kAbs == 0 {
        *fcr |= if a & kAbs != 0 { 0x10020 } else { 0x20040 };
        return sign | kAbs;
    }
    if a & kAbs == 0 {
        return sign;
    }
    let (x, y) = (unpack(a), unpack(b));
    let num = (x.m as u64) << 25;
    let m = (y.m as u64) | 0x80_0000; // the leading one is always there: tells the compiler this is never zero
    let mut q = num / m;
    let mut sticky = num % m != 0;
    let mut e = x.e - y.e + 127;
    let mut drop = 2;
    if q >> 25 == 0 {
        drop = 1;
        e -= 1;
    }
    sticky = sticky || q & ((1 << (drop - 1)) - 1) != 0;
    let half = (q >> (drop - 1)) & 1 != 0;
    q >>= drop;
    if half && (sticky || q & 1 != 0) {
        q += 1;
    }
    if q >> 24 != 0 {
        q >>= 1;
        e += 1;
    }
    pack(fcr, FpValue { sign: x.sign ^ y.sign, e, m: q as u32 })
}
#[inline(always)]
pub fn fp_cvt_w_s(x: u32) -> u32 {
    let e = exponent(x) as i32;
    let negative = x & kSign != 0;
    if e <= 126 {
        return 0;
    }
    if e >= 158 {
        return if negative { 0x8000_0000 } else { 0x7FFF_FFFF };
    }
    let m = (x & 0x7F_FFFF) | 0x80_0000;
    let v = if e >= 150 { m << (e - 150) } else { m >> (150 - e) };
    if negative { v.wrapping_neg() } else { v }
}
#[inline(always)]
pub fn fp_cvt_s_w(v: u32) -> u32 {
    let sign = v & kSign;
    let n = if sign != 0 { v.wrapping_neg() } else { v };
    if n == 0 {
        return 0;
    }
    let top = 31 - n.leading_zeros() as i32;
    let m = if top > 23 { n >> (top - 23) } else { n << (23 - top) };
    sign | (((top + 127) as u32) << 23) | (m & 0x7F_FFFF)
}
#[inline(always)]
pub unsafe fn fpu_compare(c: *mut Cpu, condition: bool) {
    (*c).fcr31 = if condition { (*c).fcr31 | kFpuCondition } else { (*c).fcr31 & !kFpuCondition };
}

// ---- multiply, divide and the common 128-bit instructions ----
#[inline(always)]
unsafe fn set_hilo(c: *mut Cpu, pipe: i32, v: u64) {
    let i = (pipe & 1) as usize;
    (*c).lo.sd[i] = v as u32 as i32 as i64;
    (*c).hi.sd[i] = (v >> 32) as u32 as i32 as i64;
}
#[inline(always)]
unsafe fn hilo(c: *mut Cpu, pipe: i32) -> u64 {
    let i = (pipe & 1) as usize * 2;
    (((*c).hi.w[i] as u64) << 32) | (*c).lo.w[i] as u64
}
#[inline(always)]
pub unsafe fn mmi_mult(c: *mut Cpu, pipe: i32, s: u32, t: u32) {
    set_hilo(c, pipe, (s as i32 as i64 * t as i32 as i64) as u64);
}
#[inline(always)]
pub unsafe fn mmi_multu(c: *mut Cpu, pipe: i32, s: u32, t: u32) {
    set_hilo(c, pipe, s as u64 * t as u64);
}
#[inline(always)]
pub unsafe fn mmi_madd(c: *mut Cpu, pipe: i32, s: u32, t: u32) {
    set_hilo(c, pipe, hilo(c, pipe).wrapping_add((s as i32 as i64 * t as i32 as i64) as u64));
}
#[inline(always)]
pub unsafe fn mmi_maddu(c: *mut Cpu, pipe: i32, s: u32, t: u32) {
    set_hilo(c, pipe, hilo(c, pipe).wrapping_add(s as u64 * t as u64));
}
#[inline(always)]
pub unsafe fn mmi_div(c: *mut Cpu, pipe: i32, s: u32, t: u32) {
    let (n, m) = (s as i32, t as i32);
    let (q, r) = if m == 0 { (if n < 0 { 1 } else { -1 }, n) } else { (n.wrapping_div(m), n.wrapping_rem(m)) };
    let i = (pipe & 1) as usize;
    (*c).lo.sd[i] = q as i64;
    (*c).hi.sd[i] = r as i64;
}
#[inline(always)]
pub unsafe fn mmi_divu(c: *mut Cpu, pipe: i32, s: u32, t: u32) {
    let (q, r) = if t == 0 { (!0, s) } else { (s / t, s % t) };
    let i = (pipe & 1) as usize;
    (*c).lo.sd[i] = q as i32 as i64;
    (*c).hi.sd[i] = r as i32 as i64;
}
macro_rules! simd {
    ($name:ident, $s:ident, $t:ident, $e:expr) => {
        #[inline(always)]
        pub unsafe fn $name(d: *mut Reg128, s: *const Reg128, t: *const Reg128) {
            let ($s, $t) = (*s, *t);
            *d = $e;
        }
    };
}
simd!(mmi_por, s, t, Reg128 { d: [s.d[0] | t.d[0], s.d[1] | t.d[1]] });
simd!(mmi_pand, s, t, Reg128 { d: [s.d[0] & t.d[0], s.d[1] & t.d[1]] });
simd!(mmi_pxor, s, t, Reg128 { d: [s.d[0] ^ t.d[0], s.d[1] ^ t.d[1]] });
simd!(mmi_pnor, s, t, Reg128 { d: [!(s.d[0] | t.d[0]), !(s.d[1] | t.d[1])] });
simd!(mmi_pcpyld, s, t, Reg128 { d: [t.d[0], s.d[0]] });
simd!(mmi_pcpyud, s, t, Reg128 { d: [s.d[1], t.d[1]] });
simd!(mmi_pextlw, s, t, Reg128 { w: [t.w[0], s.w[0], t.w[1], s.w[1]] });
#[inline(always)]
pub unsafe fn mmi_paddub(d: *mut Reg128, s: *const Reg128, t: *const Reg128) {
    let (s, t) = ((*s).b, (*t).b);
    let mut out = [0u8; 16];
    let mut i = 0;
    while i < 16 {
        out[i] = s[i].saturating_add(t[i]);
        i += 1;
    }
    (*d).b = out;
}
#[inline(always)]
pub unsafe fn mmi_psubb(d: *mut Reg128, s: *const Reg128, t: *const Reg128) {
    let (s, t) = ((*s).b, (*t).b);
    let mut out = [0u8; 16];
    let mut i = 0;
    while i < 16 {
        out[i] = s[i].wrapping_sub(t[i]);
        i += 1;
    }
    (*d).b = out;
}
