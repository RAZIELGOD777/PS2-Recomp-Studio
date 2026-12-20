/* PS2 Recomp Studio: the Emotion Engine (R5900) for the exported C source.
   `c` is the processor. c->r[A0].w[0] is the low 32 bits of register a0, .d[0] the low 64 bits, .sd[0] the same signed.
   ld8..ld128 and st8..st128 read and write PS2 memory. ps2_*() are services of the PS2 runtime (ee_ops.h).
   ee_ops.cpp checks at compile time that this layout is the runtime's. */
#ifndef PS2_STUDIO_EE_H
#define PS2_STUDIO_EE_H
#include <stdbool.h>
#include <stdint.h>

typedef union {
    _Alignas(16) uint64_t d[2];
    int64_t sd[2];
    uint32_t w[4];
    int32_t sw[4];
    uint16_t h[8];
    int16_t sh[8];
    uint8_t b[16];
    int8_t sb[16];
    float f[4];
} Reg128;

typedef struct {
    Reg128 vf[32];
    Reg128 acc;
    uint16_t vi[16];
    uint32_t q, p, i, r, mac, status, clip, cmsar0, tpc;
} Vu0Regs;

typedef struct Cpu {
    Reg128 r[32];        /* the general registers, 128 bits each */
    Reg128 hi, lo;
    uint32_t sa, pc;
    int32_t budget;      /* cycles left before the next interrupt check */
    uint32_t base;       /* where a relocatable module is loaded */
    uint32_t f[32];      /* the float registers, as bits */
    uint32_t facc, fcr31;
    Vu0Regs vu0;
    uint32_t cop0[32];
    uint32_t pcr[2];
    uint64_t pcr_at;
} Cpu;

/* MIPS register names */
enum { ZERO, AT, V0, V1, A0, A1, A2, A3, T0, T1, T2, T3, T4, T5, T6, T7,
       S0, S1, S2, S3, S4, S5, S6, S7, T8, T9, K0, K1, GP, SP, FP, RA };

#define kMaxDepth 192u
#define kUnwind 1u
#define kFpuCondition (1u << 23)
#define kSign 0x80000000u
#define kAbs 0x7FFFFFFFu
#define TAIL __attribute__((musttail))
#define EE static inline __attribute__((always_inline, unused))
#define likely(x) __builtin_expect(!!(x), 1)
#define unlikely(x) __builtin_expect(!!(x), 0)

#ifdef __APPLE__
#define PS2_SYMBOL(x) __asm__("_" x)
#else
#define PS2_SYMBOL(x) __asm__(x)
#endif
extern uint8_t g_ram[] PS2_SYMBOL("_ZN3ps25g_ramE");
extern uint8_t g_spr[] PS2_SYMBOL("_ZN3ps25g_sprE");
extern uint32_t g_store_ram_end PS2_SYMBOL("_ZN3ps215g_store_ram_endE");

/* memory that is not plain RAM: devices, mirrors, the write watch */
uint8_t ps2_slow_ld8(uint32_t a);
uint16_t ps2_slow_ld16(uint32_t a);
uint32_t ps2_slow_ld32(uint32_t a);
uint64_t ps2_slow_ld64(uint32_t a);
void ps2_slow_ld128(uint32_t a, Reg128 *out);
void ps2_st8_other(uint32_t a, uint8_t v);
void ps2_st16_other(uint32_t a, uint16_t v);
void ps2_st32_other(uint32_t a, uint32_t v);
void ps2_st64_other(uint32_t a, uint64_t v);
void ps2_st128_other(uint32_t a, const Reg128 *v);

/* ---- memory ---- */
EE uint8_t *ee_fast(uint32_t a) {
    if (likely(a < (32u << 20))) return g_ram + a;
    if ((a >> 14) == (0x70000000u >> 14)) return g_spr + (a & 0x3FFFu);
    return 0;
}
#define EE_LOAD(name, type) \
    EE type name(uint32_t a) { uint8_t *p = ee_fast(a); if (p) { type v; __builtin_memcpy(&v, p, sizeof v); return v; } return ps2_slow_##name(a); }
EE_LOAD(ld8, uint8_t)
EE_LOAD(ld16, uint16_t)
EE_LOAD(ld32, uint32_t)
EE_LOAD(ld64, uint64_t)
EE void ld128(uint32_t a, Reg128 *out) { uint8_t *p = ee_fast(a); if (p) __builtin_memcpy(out, p, 16); else ps2_slow_ld128(a, out); }
#define EE_STORE(name, type) \
    EE void name(uint32_t a, type v) { if (likely(a < g_store_ram_end)) __builtin_memcpy(g_ram + a, &v, sizeof v); else ps2_##name##_other(a, v); }
EE_STORE(st8, uint8_t)
EE_STORE(st16, uint16_t)
EE_STORE(st32, uint32_t)
EE_STORE(st64, uint64_t)
EE void st128(uint32_t a, const Reg128 *v) { if (likely(a < g_store_ram_end)) __builtin_memcpy(g_ram + a, v, 16); else ps2_st128_other(a, v); }

/* a 32-bit result, sign extended into the register like the R5900 does */
EE void set32(Reg128 *r, uint32_t v) { r->sd[0] = (int32_t)v; }
EE void set64(Reg128 *r, uint64_t v) { r->d[0] = v; }

/* unaligned loads and stores */
EE uint64_t mask_below(uint32_t bits) { return bits >= 64 ? ~0ull : (1ull << bits) - 1; }
EE void lwl(Reg128 *rt, uint32_t a) { uint32_t s = (3u - (a & 3u)) * 8u, m = ld32(a & ~3u); rt->sd[0] = (int32_t)((m << s) | (rt->w[0] & (uint32_t)mask_below(s))); }
EE void lwr(Reg128 *rt, uint32_t a) {
    uint32_t s = (a & 3u) * 8u, m = ld32(a & ~3u), v = (m >> s) | (rt->w[0] & ~(uint32_t)mask_below(32 - s));
    if (s == 0) rt->sd[0] = (int32_t)v; else rt->w[0] = v;
}
EE void ldl(Reg128 *rt, uint32_t a) { uint32_t s = (7u - (a & 7u)) * 8u; uint64_t m = ld64(a & ~7u); rt->d[0] = (m << s) | (rt->d[0] & mask_below(s)); }
EE void ldr(Reg128 *rt, uint32_t a) { uint32_t s = (a & 7u) * 8u; uint64_t m = ld64(a & ~7u); rt->d[0] = (m >> s) | (rt->d[0] & ~mask_below(64 - s)); }
EE void swl(const Reg128 *rt, uint32_t a) { uint32_t s = (3u - (a & 3u)) * 8u, m = ld32(a & ~3u); st32(a & ~3u, (rt->w[0] >> s) | (m & ~(uint32_t)mask_below(32 - s))); }
EE void swr(const Reg128 *rt, uint32_t a) { uint32_t s = (a & 3u) * 8u, m = ld32(a & ~3u); st32(a & ~3u, (rt->w[0] << s) | (m & (uint32_t)mask_below(s))); }
EE void sdl(const Reg128 *rt, uint32_t a) { uint32_t s = (7u - (a & 7u)) * 8u; uint64_t m = ld64(a & ~7u); st64(a & ~7u, (rt->d[0] >> s) | (m & ~mask_below(64 - s))); }
EE void sdr(const Reg128 *rt, uint32_t a) { uint32_t s = (a & 7u) * 8u; uint64_t m = ld64(a & ~7u); st64(a & ~7u, (rt->d[0] << s) | (m & mask_below(s))); }

/* ---- floats: the PS2's own arithmetic (no NaN, no infinity, truncating), on the bits of the numbers ---- */
typedef struct { uint32_t sign; int32_t e; uint32_t m; } FpValue;
EE uint32_t fp_exponent(uint32_t x) { return (x >> 23) & 0xFFu; }
EE uint32_t fp_flush(uint32_t x) { return fp_exponent(x) ? x : (x & kSign); }
EE int32_t fp_key(uint32_t x) { x = fp_flush(x); int32_t m = (int32_t)(x & kAbs); return (x & kSign) ? -m : m; }
EE uint32_t fp_max(uint32_t a, uint32_t b) { int32_t x = (int32_t)a, y = (int32_t)b; return (x < 0 && y < 0) ? (x < y ? a : b) : (x > y ? a : b); }
EE uint32_t fp_min(uint32_t a, uint32_t b) { int32_t x = (int32_t)a, y = (int32_t)b; return (x < 0 && y < 0) ? (x > y ? a : b) : (x < y ? a : b); }
EE FpValue fp_unpack(uint32_t x) {
    uint32_t e = fp_exponent(x);
    return (FpValue){x & kSign, (int32_t)e, e ? (x & 0x7FFFFFu) | 0x800000u : 0u};
}
EE uint32_t fp_pack(uint32_t *fcr, FpValue v) {
    if (!v.m || v.e <= 0) return v.sign;
    if (v.e > 255) { *fcr |= 0x8010u; return v.sign | kAbs; }
    return v.sign | ((uint32_t)v.e << 23) | (v.m & 0x7FFFFFu);
}
EE FpValue fp_add_value(FpValue a, FpValue b) {
    if (!b.m) return a.m ? a : (FpValue){a.sign & b.sign, 0, 0};
    if (!a.m) return b;
    if (b.e > a.e || (b.e == a.e && b.m > a.m)) { FpValue t = a; a = b; b = t; }
    int32_t e = a.e, diff = a.e - b.e;
    uint32_t ma = a.m << 1, mb = diff > 25 ? 0u : (b.m << 1) >> diff;
    if (a.sign != b.sign) {
        ma -= mb;
        if (!ma) return (FpValue){0, 0, 0};
        int32_t shift = __builtin_clz(ma) - 7;
        ma <<= shift;
        e -= shift;
    } else {
        ma += mb;
        if (ma & 0x2000000u) { ma >>= 1; ++e; }
    }
    return (FpValue){a.sign, e, ma >> 1};
}
EE FpValue fp_mul_value(uint32_t a, uint32_t b) {
    FpValue x = fp_unpack(a), y = fp_unpack(b);
    uint32_t sign = x.sign ^ y.sign;
    if (!x.m || !y.m) return (FpValue){sign, 0, 0};
    uint64_t p = (uint64_t)x.m * y.m - ((y.m >> 1) & 1u);
    int32_t e = x.e + y.e - 127;
    if (p >> 47) { p >>= 24; ++e; } else p >>= 23;
    return (FpValue){sign, e, (uint32_t)p};
}
EE FpValue fp_negated(FpValue v) { v.sign ^= kSign; return v; }
EE uint32_t fp_ee_add(uint32_t *fcr, uint32_t a, uint32_t b) { return fp_pack(fcr, fp_add_value(fp_unpack(a), fp_unpack(b))); }
EE uint32_t fp_ee_sub(uint32_t *fcr, uint32_t a, uint32_t b) { return fp_pack(fcr, fp_add_value(fp_unpack(a), fp_negated(fp_unpack(b)))); }
EE uint32_t fp_ee_mul(uint32_t *fcr, uint32_t a, uint32_t b) { return fp_pack(fcr, fp_mul_value(a, b)); }
EE uint32_t fp_ee_madd(uint32_t *fcr, uint32_t acc, uint32_t a, uint32_t b) { return fp_pack(fcr, fp_add_value(fp_unpack(acc), fp_mul_value(a, b))); }
EE uint32_t fp_ee_msub(uint32_t *fcr, uint32_t acc, uint32_t a, uint32_t b) { return fp_pack(fcr, fp_add_value(fp_unpack(acc), fp_negated(fp_mul_value(a, b)))); }
EE uint32_t fp_ee_div(uint32_t *fcr, uint32_t a, uint32_t b) {
    a = fp_flush(a);
    b = fp_flush(b);
    uint32_t sign = (a ^ b) & kSign;
    if (!(b & kAbs)) { *fcr |= (a & kAbs) ? 0x10020u : 0x20040u; return sign | kAbs; }
    if (!(a & kAbs)) return sign;
    FpValue x = fp_unpack(a), y = fp_unpack(b);
    uint64_t num = (uint64_t)x.m << 25, q = num / y.m;
    bool sticky = num % y.m != 0;
    int32_t e = x.e - y.e + 127, drop = 2;
    if (!(q >> 25)) { drop = 1; --e; }
    sticky = sticky || (q & ((1u << (drop - 1)) - 1)) != 0;
    bool half = (q >> (drop - 1)) & 1u;
    q >>= drop;
    if (half && (sticky || (q & 1u))) ++q;
    if (q >> 24) { q >>= 1; ++e; }
    return fp_pack(fcr, (FpValue){x.sign ^ y.sign, e, (uint32_t)q});
}
EE uint32_t fp_cvt_w_s(uint32_t x) {
    int32_t e = (int32_t)fp_exponent(x);
    bool negative = (x & kSign) != 0;
    if (e <= 126) return 0;
    if (e >= 158) return negative ? 0x80000000u : 0x7FFFFFFFu;
    uint32_t m = (x & 0x7FFFFFu) | 0x800000u, v = e >= 150 ? m << (e - 150) : m >> (150 - e);
    return negative ? 0u - v : v;
}
EE uint32_t fp_cvt_s_w(uint32_t v) {
    uint32_t sign = v & kSign, n = sign ? 0u - v : v;
    if (!n) return 0;
    int32_t top = 31 - __builtin_clz(n);
    uint32_t m = top > 23 ? n >> (top - 23) : n << (23 - top);
    return sign | ((uint32_t)(top + 127) << 23) | (m & 0x7FFFFFu);
}
EE void fpu_compare(Cpu *c, bool condition) { c->fcr31 = condition ? (c->fcr31 | kFpuCondition) : (c->fcr31 & ~kFpuCondition); }

/* ---- multiply, divide and the common 128-bit instructions ---- */
EE void set_hilo(Cpu *c, int32_t pipe, uint64_t v) { c->lo.sd[pipe] = (int32_t)(uint32_t)v; c->hi.sd[pipe] = (int32_t)(uint32_t)(v >> 32); }
EE uint64_t hilo(const Cpu *c, int32_t pipe) { return ((uint64_t)c->hi.w[pipe * 2] << 32) | c->lo.w[pipe * 2]; }
EE void mmi_mult(Cpu *c, int32_t pipe, uint32_t s, uint32_t t) { set_hilo(c, pipe, (uint64_t)((int64_t)(int32_t)s * (int32_t)t)); }
EE void mmi_multu(Cpu *c, int32_t pipe, uint32_t s, uint32_t t) { set_hilo(c, pipe, (uint64_t)s * t); }
EE void mmi_madd(Cpu *c, int32_t pipe, uint32_t s, uint32_t t) { set_hilo(c, pipe, hilo(c, pipe) + (uint64_t)((int64_t)(int32_t)s * (int32_t)t)); }
EE void mmi_maddu(Cpu *c, int32_t pipe, uint32_t s, uint32_t t) { set_hilo(c, pipe, hilo(c, pipe) + (uint64_t)s * t); }
EE void mmi_div(Cpu *c, int32_t pipe, uint32_t s, uint32_t t) {
    int32_t n = (int32_t)s, m = (int32_t)t;
    if (m == 0) { c->lo.sd[pipe] = n < 0 ? 1 : -1; c->hi.sd[pipe] = n; }
    else if (n == INT32_MIN && m == -1) { c->lo.sd[pipe] = INT32_MIN; c->hi.sd[pipe] = 0; }
    else { c->lo.sd[pipe] = n / m; c->hi.sd[pipe] = n % m; }
}
EE void mmi_divu(Cpu *c, int32_t pipe, uint32_t s, uint32_t t) {
    if (t == 0) { c->lo.sd[pipe] = -1; c->hi.sd[pipe] = (int32_t)s; }
    else { c->lo.sd[pipe] = (int32_t)(s / t); c->hi.sd[pipe] = (int32_t)(s % t); }
}
EE void mmi_paddub(Reg128 *d, const Reg128 *s, const Reg128 *t) { for (int i = 0; i < 16; ++i) { uint32_t v = (uint32_t)s->b[i] + t->b[i]; d->b[i] = (uint8_t)(v > 255 ? 255 : v); } }
EE void mmi_psubb(Reg128 *d, const Reg128 *s, const Reg128 *t) { for (int i = 0; i < 16; ++i) d->b[i] = (uint8_t)(s->b[i] - t->b[i]); }
EE void mmi_por(Reg128 *d, const Reg128 *s, const Reg128 *t) { d->d[0] = s->d[0] | t->d[0]; d->d[1] = s->d[1] | t->d[1]; }
EE void mmi_pand(Reg128 *d, const Reg128 *s, const Reg128 *t) { d->d[0] = s->d[0] & t->d[0]; d->d[1] = s->d[1] & t->d[1]; }
EE void mmi_pxor(Reg128 *d, const Reg128 *s, const Reg128 *t) { d->d[0] = s->d[0] ^ t->d[0]; d->d[1] = s->d[1] ^ t->d[1]; }
EE void mmi_pnor(Reg128 *d, const Reg128 *s, const Reg128 *t) { d->d[0] = ~(s->d[0] | t->d[0]); d->d[1] = ~(s->d[1] | t->d[1]); }
EE void mmi_pcpyld(Reg128 *d, const Reg128 *s, const Reg128 *t) { uint64_t lo = t->d[0], hi = s->d[0]; d->d[0] = lo; d->d[1] = hi; }
EE void mmi_pcpyud(Reg128 *d, const Reg128 *s, const Reg128 *t) { uint64_t lo = s->d[1], hi = t->d[1]; d->d[0] = lo; d->d[1] = hi; }
EE void mmi_pextlw(Reg128 *d, const Reg128 *s, const Reg128 *t) { uint32_t a = t->w[0], b = s->w[0], e = t->w[1], f = s->w[1]; d->w[0] = a; d->w[1] = b; d->w[2] = e; d->w[3] = f; }

#endif
