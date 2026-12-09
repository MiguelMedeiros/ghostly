// guards: #10663
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "../../..");
const compatSource = join(root, "tools/scripts/appimage-freetype-colr-compat.c");
const repackScript = join(root, "tools/scripts/appimage-fix-freetype-colr.sh");

const FAKE_FREETYPE_C = `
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

#ifndef FAKE_FT_MINOR
#define FAKE_FT_MINOR 14
#endif

static int dummy_lib = 1;
static FT_Byte table_nonvar[64] = { 1, 2, 3, 4 };
static FT_Byte table_var[64] = { 9, 8, 7, 6 };

int FT_Init_FreeType(FT_Library *alib) {
    *alib = &dummy_lib;
    return 0;
}

int FT_Done_FreeType(FT_Library lib) {
    (void)lib;
    return 0;
}

void FT_Library_Version(FT_Library lib, FT_Int *amajor, FT_Int *aminor, FT_Int *apatch) {
    (void)lib;
    *amajor = 2;
    *aminor = FAKE_FT_MINOR;
    *apatch = 3;
}

#if FAKE_FT_MINOR >= 13
typedef struct {
    FT_UInt num_color_stops;
    FT_UInt current_color_stop;
    FT_Byte *p;
    FT_Bool read_variable;
} FT_ColorStopIterator_Host;

typedef struct {
    FT_Fixed stop_offset;
    FT_ColorIndex color;
} FT_ColorStop_Host;
#else
typedef struct {
    FT_UInt num_color_stops;
    FT_UInt current_color_stop;
    FT_Byte *p;
} FT_ColorStopIterator_Host;

typedef struct {
    FT_F2Dot14 stop_offset;
    FT_ColorIndex color;
} FT_ColorStop_Host;
#endif

typedef struct {
    int extend;
    FT_ColorStopIterator_Host color_stop_iterator;
} FT_ColorLine_Host;

typedef struct {
    int format;
    union {
        FT_LayerIterator colr_layers;
        struct { FT_ColorIndex color; } solid;
        struct { FT_ColorLine_Host colorline; FT_Vector p0, p1, p2; } linear_gradient;
        struct { FT_ColorLine_Host colorline; FT_Vector c0; FT_Pos r0; FT_Vector c1; FT_Pos r1; } radial_gradient;
        struct { FT_ColorLine_Host colorline; FT_Vector center; FT_Fixed start_angle, end_angle; } sweep_gradient;
        struct { FT_OpaquePaint paint; FT_Affine23 affine; } transform;
    } u;
} FT_COLR_Paint_Host;

FT_Bool FT_Get_Paint(FT_Face face, FT_OpaquePaint opaque_paint, FT_COLR_Paint_Host *apaint) {
    (void)face;
    if (!apaint || !opaque_paint.p) return 0;
    memset(apaint, 0, sizeof(*apaint));
    int kind = opaque_paint.p[0];
    if (kind == 4) {
        apaint->format = 4; /* FT_COLR_PAINTFORMAT_LINEAR_GRADIENT */
        apaint->u.linear_gradient.colorline.extend = 2;
        apaint->u.linear_gradient.colorline.color_stop_iterator.num_color_stops = 3;
        apaint->u.linear_gradient.colorline.color_stop_iterator.current_color_stop = 0;
        apaint->u.linear_gradient.colorline.color_stop_iterator.p = table_nonvar;
#if FAKE_FT_MINOR >= 13
        apaint->u.linear_gradient.colorline.color_stop_iterator.read_variable = 0;
#endif
        apaint->u.linear_gradient.p0.x = 101;
        apaint->u.linear_gradient.p0.y = 202;
        apaint->u.linear_gradient.p1.x = 303;
        apaint->u.linear_gradient.p1.y = 404;
        apaint->u.linear_gradient.p2.x = 505;
        apaint->u.linear_gradient.p2.y = 606;
        return 1;
    }
    if (kind == 6) {
        apaint->format = 6; /* FT_COLR_PAINTFORMAT_RADIAL_GRADIENT (variable stops) */
        apaint->u.radial_gradient.colorline.extend = 1;
        apaint->u.radial_gradient.colorline.color_stop_iterator.num_color_stops = 2;
        apaint->u.radial_gradient.colorline.color_stop_iterator.current_color_stop = 0;
        apaint->u.radial_gradient.colorline.color_stop_iterator.p = table_var;
#if FAKE_FT_MINOR >= 13
        apaint->u.radial_gradient.colorline.color_stop_iterator.read_variable = 1;
#endif
        apaint->u.radial_gradient.c0.x = 11;
        apaint->u.radial_gradient.c0.y = 22;
        apaint->u.radial_gradient.r0 = 33;
        apaint->u.radial_gradient.c1.x = 44;
        apaint->u.radial_gradient.c1.y = 55;
        apaint->u.radial_gradient.r1 = 66;
        return 1;
    }
    if (kind == 8) {
        apaint->format = 8; /* FT_COLR_PAINTFORMAT_SWEEP_GRADIENT */
        apaint->u.sweep_gradient.colorline.extend = 0;
        apaint->u.sweep_gradient.colorline.color_stop_iterator.num_color_stops = 2;
        apaint->u.sweep_gradient.colorline.color_stop_iterator.current_color_stop = 0;
        apaint->u.sweep_gradient.colorline.color_stop_iterator.p = table_nonvar;
#if FAKE_FT_MINOR >= 13
        apaint->u.sweep_gradient.colorline.color_stop_iterator.read_variable = 0;
#endif
        apaint->u.sweep_gradient.center.x = 77;
        apaint->u.sweep_gradient.center.y = 88;
        apaint->u.sweep_gradient.start_angle = 0x10000L;
        apaint->u.sweep_gradient.end_angle = 0x20000L;
        return 1;
    }
    if (kind == 12) {
        apaint->format = 12; /* FT_COLR_PAINTFORMAT_TRANSFORM */
        apaint->u.transform.paint.p = table_nonvar;
        apaint->u.transform.paint.insert_root_transform = 1;
        apaint->u.transform.affine.xx = 0x10000L;
        apaint->u.transform.affine.yy = 0x10000L;
        apaint->u.transform.affine.dx = 42;
        return 1;
    }
    return 0;
}

FT_Bool FT_Get_Colorline_Stops(FT_Face face, FT_ColorStop_Host *stop, FT_ColorStopIterator_Host *it) {
    (void)face;
    if (!stop || !it) return 0;
    if (it->current_color_stop >= it->num_color_stops) return 0;
#if FAKE_FT_MINOR >= 13
    /* Simulate FreeType >= 2.13 bug when caller passes uninitialized garbage in read_variable:
       variable stops advance by 10 bytes, non-variable by 6 bytes, and unexpected read_variable
       for table_nonvar aborts stop iteration early (just like Noto-COLRv1.ttf on Fedora 44). */
    int expected_var = (it->p >= table_var && it->p < table_var + sizeof(table_var)) ? 1 : 0;
    if ((int)(it->read_variable != 0) != expected_var) {
        return 0;
    }
    static const FT_Fixed offsets_213[3] = { 0x00000L, 0x08000L, 0x10000L };
    stop->stop_offset = offsets_213[it->current_color_stop];
#else
    static const FT_F2Dot14 offsets_211[3] = { 0x0000, 0x2000, 0x4000 };
    stop->stop_offset = offsets_211[it->current_color_stop];
#endif
    stop->color.palette_index = (FT_UShort)(10 + it->current_color_stop);
    stop->color.alpha = 0x4000;
    it->p += expected_var_stride: ;
#if FAKE_FT_MINOR >= 13
    it->p += it->read_variable ? 10 : 6;
#else
    it->p += 6;
#endif
    it->current_color_stop += 1;
    return 1;
}
`.replace("    it->p += expected_var_stride: ;\n", "");

const CONSUMER_211_C = `
#include <stdint.h>
#include <stdio.h>
#include <string.h>

typedef unsigned char FT_Byte;
typedef unsigned char FT_Bool;
typedef uint16_t FT_UShort;
typedef int16_t FT_F2Dot14;
typedef uint32_t FT_UInt;
typedef long FT_Fixed;
typedef long FT_Pos;
typedef void *FT_Face;

typedef struct { FT_Pos x, y; } FT_Vector;
typedef struct { FT_Fixed xx, xy, dx, yx, yy, dy; } FT_Affine23;
typedef struct { FT_UInt num_layers, layer; FT_Byte *p; } FT_LayerIterator;
typedef struct { FT_UShort palette_index; FT_F2Dot14 alpha; } FT_ColorIndex;
typedef struct { FT_Byte *p; FT_Bool insert_root_transform; } FT_OpaquePaint;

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
    int extend;
    FT_ColorStopIterator_211 color_stop_iterator;
} FT_ColorLine_211;

typedef struct {
    int format;
    union {
        FT_LayerIterator colr_layers;
        struct { FT_ColorIndex color; } solid;
        struct { FT_ColorLine_211 colorline; FT_Vector p0, p1, p2; } linear_gradient;
        struct { FT_ColorLine_211 colorline; FT_Vector c0; FT_Pos r0; FT_Vector c1; FT_Pos r1; } radial_gradient;
        struct { FT_ColorLine_211 colorline; FT_Vector center; FT_Fixed start_angle, end_angle; } sweep_gradient;
        struct { FT_OpaquePaint paint; FT_Affine23 affine; } transform;
    } u;
} FT_COLR_Paint_211;

extern FT_Bool FT_Get_Paint(FT_Face face, FT_OpaquePaint opaque_paint, FT_COLR_Paint_211 *apaint);
extern FT_Bool FT_Get_Colorline_Stops(FT_Face face, FT_ColorStop_211 *stop, FT_ColorStopIterator_211 *it);

static int check_canary(const unsigned char *buf, size_t len, const char *label) {
    for (size_t i = 0; i < len; i++) {
        if (buf[i] != 0xA5) {
            fprintf(stderr, "canary overwritten in %s at byte %zu: 0x%02x\\n", label, i, buf[i]);
            return 0;
        }
    }
    return 1;
}

int ghostly_consumer_211(void) {
    struct {
        FT_COLR_Paint_211 paint;
        unsigned char canary[32];
    } frame;
    struct {
        FT_ColorStop_211 stop;
        unsigned char canary[32];
    } stop_frame;

    /* 1. Linear gradient (non-variable stops) */
    memset(&frame, 0xA5, sizeof(frame));
    FT_Byte tag_linear = 4;
    FT_OpaquePaint op = { &tag_linear, 0 };
    if (!FT_Get_Paint(NULL, op, &frame.paint)) { fprintf(stderr, "linear FT_Get_Paint failed\\n"); return 1; }
    if (!check_canary(frame.canary, sizeof(frame.canary), "linear paint")) return 2;
    if (frame.paint.u.linear_gradient.p0.x != 101 || frame.paint.u.linear_gradient.p2.y != 606) {
        fprintf(stderr, "linear coords shifted: p0.x=%ld p2.y=%ld\\n",
                frame.paint.u.linear_gradient.p0.x, frame.paint.u.linear_gradient.p2.y);
        return 3;
    }
    /* Poison stack memory around copied 16-byte iterator so an unshimmed 24-byte reader sees non-zero read_variable */
    struct {
        FT_ColorStopIterator_211 it;
        unsigned char poison[16];
    } iter_box;
    memset(&iter_box, 0xFF, sizeof(iter_box));
    iter_box.it = frame.paint.u.linear_gradient.colorline.color_stop_iterator;
    FT_F2Dot14 got_offsets[3] = { -1, -1, -1 };
    FT_UInt count = 0;
    memset(&stop_frame, 0xA5, sizeof(stop_frame));
    while (FT_Get_Colorline_Stops(NULL, &stop_frame.stop, &iter_box.it)) {
        if (!check_canary(stop_frame.canary, sizeof(stop_frame.canary), "linear stop")) return 4;
        if (count < 3) got_offsets[count] = stop_frame.stop.stop_offset;
        count++;
    }
    if (count != 3 || got_offsets[0] != 0x0000 || got_offsets[1] != 0x2000 || got_offsets[2] != 0x4000) {
        fprintf(stderr, "linear stops mismatch: count=%u offsets=[0x%x,0x%x,0x%x]\\n",
                count, got_offsets[0], got_offsets[1], got_offsets[2]);
        return 5;
    }

    /* 2. Radial gradient (variable stops: read_variable == 1 in FreeType >= 2.13) */
    memset(&frame, 0xA5, sizeof(frame));
    FT_Byte tag_radial = 6;
    op.p = &tag_radial;
    if (!FT_Get_Paint(NULL, op, &frame.paint)) { fprintf(stderr, "radial FT_Get_Paint failed\\n"); return 6; }
    if (!check_canary(frame.canary, sizeof(frame.canary), "radial paint")) return 7;
    if (frame.paint.u.radial_gradient.c0.x != 11 || frame.paint.u.radial_gradient.r1 != 66) {
        fprintf(stderr, "radial coords shifted: c0.x=%ld r1=%ld\\n",
                frame.paint.u.radial_gradient.c0.x, frame.paint.u.radial_gradient.r1);
        return 8;
    }
    memset(&iter_box, 0x00, sizeof(iter_box));
    iter_box.it = frame.paint.u.radial_gradient.colorline.color_stop_iterator;
    count = 0;
    while (FT_Get_Colorline_Stops(NULL, &stop_frame.stop, &iter_box.it)) {
        if (!check_canary(stop_frame.canary, sizeof(stop_frame.canary), "radial stop")) return 9;
        count++;
    }
    if (count != 2) {
        fprintf(stderr, "radial variable stops mismatch: count=%u\\n", count);
        return 10;
    }

    /* 3. Sweep gradient */
    memset(&frame, 0xA5, sizeof(frame));
    FT_Byte tag_sweep = 8;
    op.p = &tag_sweep;
    if (!FT_Get_Paint(NULL, op, &frame.paint)) return 11;
    if (!check_canary(frame.canary, sizeof(frame.canary), "sweep paint")) return 12;
    if (frame.paint.u.sweep_gradient.center.x != 77 || frame.paint.u.sweep_gradient.end_angle != 0x20000L) {
        return 13;
    }

    /* 4. Non-gradient transform paint */
    memset(&frame, 0xA5, sizeof(frame));
    FT_Byte tag_transform = 12;
    op.p = &tag_transform;
    if (!FT_Get_Paint(NULL, op, &frame.paint)) return 14;
    if (!check_canary(frame.canary, sizeof(frame.canary), "transform paint")) return 15;
    if (frame.paint.u.transform.affine.dx != 42) return 16;

    return 0;
}
`;

/* A second library in the same process built against FreeType >= 2.13 headers, as host HarfBuzz is. */
const CONSUMER_213_C = `
#include <stdint.h>
#include <stdio.h>
#include <string.h>

typedef unsigned char FT_Byte;
typedef unsigned char FT_Bool;
typedef uint16_t FT_UShort;
typedef int16_t FT_F2Dot14;
typedef uint32_t FT_UInt;
typedef long FT_Fixed;
typedef long FT_Pos;
typedef void *FT_Face;

typedef struct { FT_Pos x, y; } FT_Vector;
typedef struct { FT_Fixed xx, xy, dx, yx, yy, dy; } FT_Affine23;
typedef struct { FT_UInt num_layers, layer; FT_Byte *p; } FT_LayerIterator;
typedef struct { FT_UShort palette_index; FT_F2Dot14 alpha; } FT_ColorIndex;
typedef struct { FT_Byte *p; FT_Bool insert_root_transform; } FT_OpaquePaint;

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
    int extend;
    FT_ColorStopIterator_213 color_stop_iterator;
} FT_ColorLine_213;

typedef struct {
    int format;
    union {
        FT_LayerIterator colr_layers;
        struct { FT_ColorLine_213 colorline; FT_Vector p0, p1, p2; } linear_gradient;
        struct { FT_ColorLine_213 colorline; FT_Vector c0; FT_Pos r0; FT_Vector c1; FT_Pos r1; } radial_gradient;
        struct { FT_OpaquePaint paint; FT_Affine23 affine; } transform;
    } u;
} FT_COLR_Paint_213;

extern FT_Bool FT_Get_Paint(FT_Face face, FT_OpaquePaint opaque_paint, FT_COLR_Paint_213 *apaint);
extern FT_Bool FT_Get_Colorline_Stops(FT_Face face, FT_ColorStop_213 *stop, FT_ColorStopIterator_213 *it);

int ghostly_consumer_213(void) {
    FT_COLR_Paint_213 paint;
    FT_ColorStop_213 stop;

    /* 1. Linear gradient: host geometry and 16.16 stop offsets, unchanged */
    memset(&paint, 0xA5, sizeof(paint));
    FT_Byte tag_linear = 4;
    FT_OpaquePaint op = { &tag_linear, 0 };
    if (!FT_Get_Paint(NULL, op, &paint)) { fprintf(stderr, "2.13 linear FT_Get_Paint failed\\n"); return 21; }
    if (paint.u.linear_gradient.p0.x != 101 || paint.u.linear_gradient.p2.y != 606 ||
        paint.u.linear_gradient.colorline.color_stop_iterator.num_color_stops != 3 ||
        paint.u.linear_gradient.colorline.color_stop_iterator.read_variable != 0) {
        fprintf(stderr, "2.13 linear paint translated: p0.x=%ld p2.y=%ld stops=%u read_variable=%u\\n",
                paint.u.linear_gradient.p0.x, paint.u.linear_gradient.p2.y,
                paint.u.linear_gradient.colorline.color_stop_iterator.num_color_stops,
                paint.u.linear_gradient.colorline.color_stop_iterator.read_variable);
        return 22;
    }
    static const FT_Fixed want_offsets[3] = { 0x00000L, 0x08000L, 0x10000L };
    FT_ColorStopIterator_213 it = paint.u.linear_gradient.colorline.color_stop_iterator;
    FT_UInt count = 0;
    while (FT_Get_Colorline_Stops(NULL, &stop, &it)) {
        if (count >= 3 || stop.stop_offset != want_offsets[count]) {
            fprintf(stderr, "2.13 linear stop %u translated: stop_offset=0x%lx\\n", count, stop.stop_offset);
            return 23;
        }
        count++;
    }
    if (count != 3) { fprintf(stderr, "2.13 linear stops: count=%u\\n", count); return 24; }

    /* 2. Radial gradient with variable stops: read_variable reaches the host as set */
    memset(&paint, 0xA5, sizeof(paint));
    FT_Byte tag_radial = 6;
    op.p = &tag_radial;
    if (!FT_Get_Paint(NULL, op, &paint)) { fprintf(stderr, "2.13 radial FT_Get_Paint failed\\n"); return 25; }
    if (paint.u.radial_gradient.c0.x != 11 || paint.u.radial_gradient.r1 != 66 ||
        paint.u.radial_gradient.colorline.color_stop_iterator.read_variable != 1) {
        fprintf(stderr, "2.13 radial paint translated: c0.x=%ld r1=%ld read_variable=%u\\n",
                paint.u.radial_gradient.c0.x, paint.u.radial_gradient.r1,
                paint.u.radial_gradient.colorline.color_stop_iterator.read_variable);
        return 26;
    }
    it = paint.u.radial_gradient.colorline.color_stop_iterator;
    count = 0;
    while (FT_Get_Colorline_Stops(NULL, &stop, &it)) count++;
    if (count != 2) { fprintf(stderr, "2.13 radial stops: count=%u\\n", count); return 27; }

    return 0;
}
`;

const MAIN_C = `
#include <stdio.h>

#ifdef WITH_213
int ghostly_consumer_213(void);
#endif
int ghostly_consumer_211(void);

int main(void) {
    int r = ghostly_consumer_211();
    if (r) return r;
#ifdef WITH_213
    r = ghostly_consumer_213();
    if (r) return r;
#endif
    printf("ALL_OK\\n");
    return 0;
}
`;

const hasCc = spawnSync("cc", ["--version"], { encoding: "utf8" }).status === 0;

describe.skipIf(!hasCc || process.platform === "win32")("appimage-freetype-colr-compat", () => {
  let dir: string;
  const ext = process.platform === "darwin" ? "dylib" : "so";

  function cc(args: string[]) {
    const res = spawnSync("cc", args, { encoding: "utf8" });
    expect(res.status, res.stderr).toBe(0);
  }

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "ghostly-ft-colr-compat-"));
    writeFileSync(join(dir, "fake_ft.c"), FAKE_FREETYPE_C);
    writeFileSync(join(dir, "consumer.c"), CONSUMER_211_C);
    writeFileSync(join(dir, "consumer213.c"), CONSUMER_213_C);
    writeFileSync(join(dir, "main.c"), MAIN_C);

    const sharedFlags = process.platform === "darwin"
      ? ["-dynamiclib"]
      : ["-shared", "-fPIC"];
    const beforeLibs = process.platform === "darwin"
      ? []
      : ["-Wl,--no-as-needed"];

    cc(["-O2", ...sharedFlags, "-DFAKE_FT_MINOR=14", join(dir, "fake_ft.c"), "-o", join(dir, `libfakeft214.${ext}`)]);
    cc(["-O2", ...sharedFlags, "-DFAKE_FT_MINOR=11", join(dir, "fake_ft.c"), "-o", join(dir, `libfakeft211.${ext}`)]);
    cc(["-O2", ...sharedFlags, "-Wall", "-Wextra", "-Werror", compatSource, ...beforeLibs, join(dir, `libfakeft214.${ext}`), `-Wl,-rpath,${dir}`, "-o", join(dir, `libcompat214.${ext}`), "-ldl", "-lpthread"]);
    cc(["-O2", ...sharedFlags, "-Wall", "-Wextra", "-Werror", compatSource, ...beforeLibs, join(dir, `libfakeft211.${ext}`), `-Wl,-rpath,${dir}`, "-o", join(dir, `libcompat211.${ext}`), "-ldl", "-lpthread"]);
    /* Built for the FreeType 2.13 ABI and linked to FreeType only, as host HarfBuzz is */
    cc(["-O2", ...sharedFlags, join(dir, "consumer213.c"), ...beforeLibs, join(dir, `libfakeft214.${ext}`), `-Wl,-rpath,${dir}`, "-o", join(dir, `libconsumer213.${ext}`)]);

    /* The 2.11 consumer is a library named like the bundled WebKitGTK, the only caller the shim translates */
    function buildWebKit(name: string, libs: string[]) {
      const out = join(dir, name);
      mkdirSync(out);
      const webkit = join(out, "libwebkit2gtk-4.1.so.0");
      const rpath = [`-Wl,-rpath,${out}`, `-Wl,-rpath,${dir}`];
      cc(["-O2", ...sharedFlags, join(dir, "consumer.c"), ...beforeLibs, ...libs.map((lib) => join(dir, `${lib}.${ext}`)), ...rpath, "-o", webkit]);
      cc(["-O2", join(dir, "main.c"), ...beforeLibs, webkit, ...rpath, "-o", join(out, "consumer")]);
      if (name === "patched_214") {
        cc(["-O2", "-DWITH_213", join(dir, "main.c"), ...beforeLibs, webkit, join(dir, `libconsumer213.${ext}`), ...rpath, "-o", join(out, "consumer_with_213")]);
      }
    }
    /* Unpatched: WebKitGTK 2.11 consumer linked directly against FreeType 2.14 */
    buildWebKit("unpatched_214", ["libfakeft214"]);
    /* Patched: libcompat placed ahead of FreeType in WebKitGTK's needed list, as patchelf --add-needed does */
    buildWebKit("patched_214", ["libcompat214", "libfakeft214"]);
    buildWebKit("patched_211", ["libcompat211", "libfakeft211"]);
  });

  afterAll(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  function runPatched(minor: 211 | 214) {
    return spawnSync(join(dir, `patched_${minor}`, "consumer"), [], { encoding: "utf8" });
  }

  it("reproduces the FreeType >= 2.13 COLRv1 buffer overflow and shifted gradient coordinates without the shim", () => {
    const run = spawnSync(join(dir, "unpatched_214", "consumer"), [], { encoding: "utf8" });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("canary overwritten");
  });

  it("translates FreeType >= 2.13 COLRv1 paints and stops cleanly into FreeType 2.11 layouts", () => {
    const run = runPatched(214);
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout.trim()).toBe("ALL_OK");
  });

  it("hands FreeType >= 2.13 values unchanged to another library in the same process", () => {
    const run = spawnSync(join(dir, "patched_214", "consumer_with_213"), [], { encoding: "utf8" });
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout.trim()).toBe("ALL_OK");
  });

  it("passes calls straight through when the host runs FreeType < 2.13", () => {
    const run = runPatched(211);
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout.trim()).toBe("ALL_OK");
  });

  it("ships an executable AppImage repack script wired before updater signing in release.yml", () => {
    expect(existsSync(repackScript)).toBe(true);
    expect(statSync(repackScript).mode & 0o111).not.toBe(0);
    const scriptText = readFileSync(repackScript, "utf8");
    expect(scriptText).toContain("libghostly-ft-colr-compat.so");
    expect(scriptText).toContain('patchelf --add-needed "$shim_name"');

    const workflow = readFileSync(join(root, ".github/workflows/release.yml"), "utf8");
    const colrStep = workflow.indexOf("tools/scripts/appimage-fix-freetype-colr.sh");
    const resign = workflow.indexOf("tauri signer sign");
    expect(colrStep).toBeGreaterThan(-1);
    expect(resign).toBeGreaterThan(colrStep);
  });
});
