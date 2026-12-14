/*
 * Translates FreeType >= 2.13 COLRv1 structures back to the FreeType 2.11 / 2.12
 * layout that Ubuntu 22.04's bundled libwebkit2gtk-4.1.so.0 (Skia) was compiled
 * against.
 *
 * linuxdeploy excludes libfreetype.so.6 from the AppImage so host HarfBuzz and
 * Fontconfig use the system FreeType. FreeType 2.13 finalized COLRv1 without a
 * soname bump:
 *   1. FT_ColorStopIterator gained `FT_Bool read_variable` (16 -> 24 bytes on
 *      64-bit), growing FT_ColorLine (24 -> 32 bytes) and FT_COLR_Paint (80 ->
 *      88 bytes) and shifting every gradient geometry field after `colorline`
 *      by 8 bytes.
 *   2. FT_ColorStop changed `stop_offset` from FT_F2Dot14 (2.14, 16-bit) to
 *      FT_Fixed (16.16, 64-bit on LP64).
 *
 * Without this adapter, rendering a COLRv1 color emoji font (such as Fedora's
 * Noto-COLRv1.ttf) in the AppImage overflows Skia's stack buffers and aborts
 * WebKitWebProcess inside colrv1_configure_skpaint.
 *
 * When the host runs FreeType < 2.13 (Ubuntu 22.04, Debian 12), calls forward
 * straight through untouched.
 *
 * The shim sits in the process's global symbol scope, so every library there
 * that calls FT_Get_Paint / FT_Get_Colorline_Stops binds to it, including host
 * libraries built for the 2.13 layouts (HarfBuzz, a newer cairo). Only calls
 * returning into the bundled libwebkit2gtk-4.1.so are translated; every other
 * caller gets the host FreeType untouched.
 */
#define _GNU_SOURCE
#define _DARWIN_C_SOURCE
#include <dlfcn.h>
#if defined(__linux__)
#include <link.h>
#endif
#include <pthread.h>
#include <stdint.h>
#include <string.h>

typedef unsigned char FT_Byte;
typedef unsigned char FT_Bool;
typedef uint16_t FT_UShort;
typedef int16_t FT_F2Dot14;
typedef uint32_t FT_UInt;
typedef int32_t FT_Int;
typedef long FT_Fixed;
typedef long FT_Pos;
typedef void *FT_Face;
typedef void *FT_Library;

typedef struct { FT_Pos x, y; } FT_Vector;
typedef struct { FT_Fixed xx, xy, dx, yx, yy, dy; } FT_Affine23;
typedef struct { FT_UInt num_layers, layer; FT_Byte *p; } FT_LayerIterator;
typedef struct { FT_UShort palette_index; FT_F2Dot14 alpha; } FT_ColorIndex;
typedef struct { FT_Byte *p; FT_Bool insert_root_transform; } FT_OpaquePaint;

typedef enum {
    FT_COLR_PAINTFORMAT_COLR_LAYERS     = 1,
    FT_COLR_PAINTFORMAT_SOLID           = 2,
    FT_COLR_PAINTFORMAT_LINEAR_GRADIENT = 4,
    FT_COLR_PAINTFORMAT_RADIAL_GRADIENT = 6,
    FT_COLR_PAINTFORMAT_SWEEP_GRADIENT  = 8,
    FT_COLR_PAINTFORMAT_GLYPH           = 10,
    FT_COLR_PAINTFORMAT_COLR_GLYPH      = 11,
    FT_COLR_PAINTFORMAT_TRANSFORM       = 12,
    FT_COLR_PAINTFORMAT_TRANSLATE       = 14,
    FT_COLR_PAINTFORMAT_SCALE           = 16,
    FT_COLR_PAINTFORMAT_ROTATE          = 24,
    FT_COLR_PAINTFORMAT_SKEW            = 28,
    FT_COLR_PAINTFORMAT_COMPOSITE       = 32,
    FT_COLR_PAINT_FORMAT_MAX            = 33,
    FT_COLR_PAINTFORMAT_UNSUPPORTED     = 255
} FT_PaintFormat;

typedef enum {
    FT_COLR_PAINT_EXTEND_PAD     = 0,
    FT_COLR_PAINT_EXTEND_REPEAT  = 1,
    FT_COLR_PAINT_EXTEND_REFLECT = 2
} FT_PaintExtend;

/* FreeType 2.11 / 2.12 (< 2.13.0) layouts expected by Ubuntu 22.04 WebKitGTK */
typedef struct {
    FT_UInt num_color_stops;
    FT_UInt current_color_stop;
    FT_Byte *p;
} FT_ColorStopIterator_211;

typedef struct {
    FT_F2Dot14 stop_offset;
    FT_ColorIndex color;
} FT_ColorStop_211;

typedef struct {
    FT_PaintExtend extend;
    FT_ColorStopIterator_211 color_stop_iterator;
} FT_ColorLine_211;

typedef struct {
    FT_ColorLine_211 colorline;
    FT_Vector p0, p1, p2;
} FT_PaintLinearGradient_211;

typedef struct {
    FT_ColorLine_211 colorline;
    FT_Vector c0;
    FT_Pos r0;
    FT_Vector c1;
    FT_Pos r1;
} FT_PaintRadialGradient_211;

typedef struct {
    FT_ColorLine_211 colorline;
    FT_Vector center;
    FT_Fixed start_angle;
    FT_Fixed end_angle;
} FT_PaintSweepGradient_211;

typedef struct {
    FT_PaintFormat format;
    union {
        FT_LayerIterator colr_layers;
        struct { FT_ColorIndex color; } solid;
        FT_PaintLinearGradient_211 linear_gradient;
        FT_PaintRadialGradient_211 radial_gradient;
        FT_PaintSweepGradient_211 sweep_gradient;
        struct { FT_OpaquePaint paint; FT_UInt glyphID; } glyph;
        struct { FT_UInt glyphID; } colr_glyph;
        struct { FT_OpaquePaint paint; FT_Affine23 affine; } transform;
        struct { FT_OpaquePaint paint; FT_Fixed dx, dy; } translate;
        struct { FT_OpaquePaint paint; FT_Fixed sx, sy, cx, cy; } scale;
        struct { FT_OpaquePaint paint; FT_Fixed angle, cx, cy; } rotate;
        struct { FT_OpaquePaint paint; FT_Fixed xa, ya, cx, cy; } skew;
        struct { FT_OpaquePaint src; int mode; FT_OpaquePaint backdrop; } composite;
    } u;
} FT_COLR_Paint_211;

/* FreeType >= 2.13.0 layouts exported by newer host libfreetype.so.6 */
typedef struct {
    FT_UInt num_color_stops;
    FT_UInt current_color_stop;
    FT_Byte *p;
    FT_Bool read_variable;
} FT_ColorStopIterator_213;

typedef struct {
    FT_Fixed stop_offset;
    FT_ColorIndex color;
} FT_ColorStop_213;

typedef struct {
    FT_PaintExtend extend;
    FT_ColorStopIterator_213 color_stop_iterator;
} FT_ColorLine_213;

typedef struct {
    FT_ColorLine_213 colorline;
    FT_Vector p0, p1, p2;
} FT_PaintLinearGradient_213;

typedef struct {
    FT_ColorLine_213 colorline;
    FT_Vector c0;
    FT_Pos r0;
    FT_Vector c1;
    FT_Pos r1;
} FT_PaintRadialGradient_213;

typedef struct {
    FT_ColorLine_213 colorline;
    FT_Vector center;
    FT_Fixed start_angle;
    FT_Fixed end_angle;
} FT_PaintSweepGradient_213;

typedef struct {
    FT_PaintFormat format;
    union {
        FT_LayerIterator colr_layers;
        struct { FT_ColorIndex color; } solid;
        FT_PaintLinearGradient_213 linear_gradient;
        FT_PaintRadialGradient_213 radial_gradient;
        FT_PaintSweepGradient_213 sweep_gradient;
        struct { FT_OpaquePaint paint; FT_UInt glyphID; } glyph;
        struct { FT_UInt glyphID; } colr_glyph;
        struct { FT_OpaquePaint paint; FT_Affine23 affine; } transform;
        struct { FT_OpaquePaint paint; FT_Fixed dx, dy; } translate;
        struct { FT_OpaquePaint paint; FT_Fixed sx, sy, cx, cy; } scale;
        struct { FT_OpaquePaint paint; FT_Fixed angle, cx, cy; } rotate;
        struct { FT_OpaquePaint paint; FT_Fixed xa, ya, cx, cy; } skew;
        struct { FT_OpaquePaint src; int mode; FT_OpaquePaint backdrop; } composite;
    } u;
} FT_COLR_Paint_213;

#if defined(__LP64__)
_Static_assert(sizeof(FT_ColorStopIterator_211) == 16, "FT_ColorStopIterator 2.11 size");
_Static_assert(sizeof(FT_ColorStopIterator_213) == 24, "FT_ColorStopIterator 2.13 size");
_Static_assert(sizeof(FT_COLR_Paint_211) == 80, "FT_COLR_Paint 2.11 size");
_Static_assert(sizeof(FT_COLR_Paint_213) == 88, "FT_COLR_Paint 2.13 size");
#endif

typedef FT_Bool (*ft_get_paint_fn)(FT_Face, FT_OpaquePaint, void *);
typedef FT_Bool (*ft_get_stops_fn)(FT_Face, void *, void *);
typedef int (*ft_init_fn)(FT_Library *);
typedef int (*ft_done_fn)(FT_Library);
typedef void (*ft_ver_fn)(FT_Library, FT_Int *, FT_Int *, FT_Int *);

static pthread_once_t init_once = PTHREAD_ONCE_INIT;
static ft_get_paint_fn real_get_paint;
static ft_get_stops_fn real_get_stops;
static int host_is_ft213 = 0;

#define WEBKIT_LIB_PREFIX "libwebkit2gtk-4.1.so"

static int is_webkit_path(const char *path) {
    if (!path) return 0;
    const char *base = strrchr(path, '/');
    base = base ? base + 1 : path;
    return strncmp(base, WEBKIT_LIB_PREFIX, sizeof(WEBKIT_LIB_PREFIX) - 1) == 0;
}

#if defined(__linux__)
static uintptr_t webkit_start;
static uintptr_t webkit_end;

static int find_webkit(struct dl_phdr_info *info, size_t size, void *data) {
    (void)size;
    (void)data;
    if (!is_webkit_path(info->dlpi_name)) return 0;
    for (ElfW(Half) i = 0; i < info->dlpi_phnum; i++) {
        const ElfW(Phdr) *ph = &info->dlpi_phdr[i];
        if (ph->p_type != PT_LOAD) continue;
        uintptr_t start = (uintptr_t)info->dlpi_addr + (uintptr_t)ph->p_vaddr;
        uintptr_t end = start + (uintptr_t)ph->p_memsz;
        if (!webkit_start || start < webkit_start) webkit_start = start;
        if (end > webkit_end) webkit_end = end;
    }
    return 1;
}

static int called_from_webkit(const void *ret) {
    uintptr_t addr = (uintptr_t)ret;
    return addr >= webkit_start && addr < webkit_end;
}
#else
/* No dl_iterate_phdr (macOS, where only the tests run): look the caller up each time. */
static int called_from_webkit(const void *ret) {
    Dl_info info;
    return dladdr(ret, &info) && is_webkit_path(info.dli_fname);
}
#endif

static void resolve_freetype(void) {
    real_get_paint = (ft_get_paint_fn)dlsym(RTLD_NEXT, "FT_Get_Paint");
    real_get_stops = (ft_get_stops_fn)dlsym(RTLD_NEXT, "FT_Get_Colorline_Stops");
    ft_init_fn p_init = (ft_init_fn)dlsym(RTLD_NEXT, "FT_Init_FreeType");
    ft_done_fn p_done = (ft_done_fn)dlsym(RTLD_NEXT, "FT_Done_FreeType");
    ft_ver_fn p_ver = (ft_ver_fn)dlsym(RTLD_NEXT, "FT_Library_Version");
    if (p_init && p_done && p_ver) {
        FT_Library lib = NULL;
        if (p_init(&lib) == 0 && lib) {
            FT_Int major = 0, minor = 0, patch = 0;
            p_ver(lib, &major, &minor, &patch);
            host_is_ft213 = (major > 2) || (major == 2 && minor >= 13);
            p_done(lib);
        }
    }
#if defined(__linux__)
    /* libwebkit2gtk-4.1.so lists the shim in DT_NEEDED, so it is mapped before any call lands here */
    if (host_is_ft213) dl_iterate_phdr(find_webkit, NULL);
#endif
}

#define TLS_RING_SIZE 64u
#define TLS_RING_MASK (TLS_RING_SIZE - 1u)

typedef struct {
    const FT_Byte *p;
    FT_UInt current;
    FT_UInt total;
    FT_Bool read_variable;
} iter_slot_t;

static _Thread_local iter_slot_t tls_slots[TLS_RING_SIZE];
static _Thread_local unsigned int tls_next = 0;

static void remember_iter(const FT_ColorStopIterator_213 *it) {
    unsigned int idx = tls_next++ & TLS_RING_MASK;
    tls_slots[idx].p = it->p;
    tls_slots[idx].current = it->current_color_stop;
    tls_slots[idx].total = it->num_color_stops;
    tls_slots[idx].read_variable = it->read_variable;
}

static FT_Bool lookup_iter(const FT_ColorStopIterator_211 *it211, unsigned int *found_idx, int *found) {
    for (unsigned int i = 0; i < TLS_RING_SIZE; i++) {
        unsigned int idx = (tls_next - 1u - i) & TLS_RING_MASK;
        if (tls_slots[idx].p == it211->p &&
            tls_slots[idx].current == it211->current_color_stop &&
            tls_slots[idx].total == it211->num_color_stops) {
            *found_idx = idx;
            *found = 1;
            return tls_slots[idx].read_variable;
        }
    }
    *found = 0;
    return 0;
}

static void convert_colorline(FT_ColorLine_211 *dst, const FT_ColorLine_213 *src) {
    dst->extend = src->extend;
    dst->color_stop_iterator.num_color_stops = src->color_stop_iterator.num_color_stops;
    dst->color_stop_iterator.current_color_stop = src->color_stop_iterator.current_color_stop;
    dst->color_stop_iterator.p = src->color_stop_iterator.p;
    remember_iter(&src->color_stop_iterator);
}

__attribute__((visibility("default")))
FT_Bool FT_Get_Paint(FT_Face face, FT_OpaquePaint opaque_paint, FT_COLR_Paint_211 *apaint) {
    const void *caller = __builtin_return_address(0);
    pthread_once(&init_once, resolve_freetype);
    if (!real_get_paint) return 0;
    if (!host_is_ft213 || !apaint || !called_from_webkit(caller)) {
        return real_get_paint(face, opaque_paint, apaint);
    }

    FT_COLR_Paint_213 p213;
    memset(&p213, 0, sizeof(p213));
    if (!real_get_paint(face, opaque_paint, &p213)) return 0;

    memset(apaint, 0, sizeof(*apaint));
    apaint->format = p213.format;
    switch (p213.format) {
        case FT_COLR_PAINTFORMAT_LINEAR_GRADIENT:
            convert_colorline(&apaint->u.linear_gradient.colorline, &p213.u.linear_gradient.colorline);
            apaint->u.linear_gradient.p0 = p213.u.linear_gradient.p0;
            apaint->u.linear_gradient.p1 = p213.u.linear_gradient.p1;
            apaint->u.linear_gradient.p2 = p213.u.linear_gradient.p2;
            break;
        case FT_COLR_PAINTFORMAT_RADIAL_GRADIENT:
            convert_colorline(&apaint->u.radial_gradient.colorline, &p213.u.radial_gradient.colorline);
            apaint->u.radial_gradient.c0 = p213.u.radial_gradient.c0;
            apaint->u.radial_gradient.r0 = p213.u.radial_gradient.r0;
            apaint->u.radial_gradient.c1 = p213.u.radial_gradient.c1;
            apaint->u.radial_gradient.r1 = p213.u.radial_gradient.r1;
            break;
        case FT_COLR_PAINTFORMAT_SWEEP_GRADIENT:
            convert_colorline(&apaint->u.sweep_gradient.colorline, &p213.u.sweep_gradient.colorline);
            apaint->u.sweep_gradient.center = p213.u.sweep_gradient.center;
            apaint->u.sweep_gradient.start_angle = p213.u.sweep_gradient.start_angle;
            apaint->u.sweep_gradient.end_angle = p213.u.sweep_gradient.end_angle;
            break;
        default:
            memcpy(apaint, &p213, sizeof(*apaint));
            break;
    }
    return 1;
}

__attribute__((visibility("default")))
FT_Bool FT_Get_Colorline_Stops(FT_Face face, FT_ColorStop_211 *color_stop, FT_ColorStopIterator_211 *iterator) {
    const void *caller = __builtin_return_address(0);
    pthread_once(&init_once, resolve_freetype);
    if (!real_get_stops) return 0;
    if (!host_is_ft213 || !iterator || !color_stop || !called_from_webkit(caller)) {
        return real_get_stops(face, color_stop, iterator);
    }

    unsigned int slot_idx = 0;
    int found = 0;
    FT_Bool read_var = lookup_iter(iterator, &slot_idx, &found);

    FT_ColorStopIterator_213 it213;
    it213.num_color_stops = iterator->num_color_stops;
    it213.current_color_stop = iterator->current_color_stop;
    it213.p = iterator->p;
    it213.read_variable = read_var;

    FT_ColorStop_213 st213;
    memset(&st213, 0, sizeof(st213));
    FT_Bool ok = real_get_stops(face, &st213, &it213);

    iterator->num_color_stops = it213.num_color_stops;
    iterator->current_color_stop = it213.current_color_stop;
    iterator->p = it213.p;
    if (found) {
        tls_slots[slot_idx].p = it213.p;
        tls_slots[slot_idx].current = it213.current_color_stop;
        tls_slots[slot_idx].total = it213.num_color_stops;
    } else {
        remember_iter(&it213);
    }

    if (ok) {
        /* 16.16 fixed-point -> 2.14 fixed-point (divide by 4, rounded and clamped) */
        long raw = st213.stop_offset;
        long rounded = raw >= 0 ? (raw + 2L) / 4L : (raw - 2L) / 4L;
        if (rounded > 32767L) rounded = 32767L;
        if (rounded < -32768L) rounded = -32768L;
        color_stop->stop_offset = (FT_F2Dot14)rounded;
        color_stop->color = st213.color;
    }
    return ok;
}
