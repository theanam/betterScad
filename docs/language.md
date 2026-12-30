# Language reference

BetterSCAD implements the OpenSCAD language in full. This page covers what is
supported, the handful of places where behaviour is worth pinning down, and the
extensions BetterSCAD adds on top.

Looking for what a particular call does, with a picture of what it makes?
That is [`reference.md`](reference.md), which is generated from the same
catalogue as the app's **Help & Reference** view. This page is the
implementation-facing companion to it.

## Compatibility

Everything below is implemented and covered by tests:

**Primitives** — `cube`, `sphere`, `cylinder`, `polyhedron`, `square`, `circle`,
`polygon`, `text`, `import`, `surface`

**Transforms** — `translate`, `rotate`, `scale`, `resize`, `mirror`,
`multmatrix`, `color`, `offset`

**Booleans and combinators** — `union`, `difference`, `intersection`, `hull`,
`minkowski`, `render`

**2D ↔ 3D** — `linear_extrude` (with `twist`, `slices`, `scale`, `v`),
`rotate_extrude` (with `angle`, `start`), `projection` (with `cut`)

**Control flow** — `if`/`else`, `for`, `intersection_for`, `let`, C-style `for`,
list comprehensions with `for`, `if`/`else`, `let` and `each`

**From OpenSCAD 2026.11** — hexadecimal numbers (`0xFF`), the bitwise
operators `&`, `|`, `~`, `<<` and `>>`, and names in any script (`größe`, `π`)

**Definitions** — `module`, `function`, function literals (`function (x) …`),
recursion, `children()` with index/range/vector selectors, `$children`

**Special variables** — `$fn`, `$fa`, `$fs`, `$t`, `$preview`, `$children`,
`$vpr`, `$vpt`, `$vpd`, `$vpf`

`$preview` is `true` for `F5` and for the app's auto-render, `false` for `F6`
and for every export. Unlike stock OpenSCAD, where F5 and F6 use different
geometry kernels, BetterSCAD produces an exact mesh either way — so the two
differ *only* for scripts that read `$preview` and simplify themselves:

```scad
$fn = $preview ? 12 : 96;   // 140 triangles while editing, 9212 on export
sphere(10);
```

**Constants** — `PI`, plus the `true` / `false` / `undef` literals

**Modifiers** — `%` background, `#` highlight, `!` root, `*` disable

**Functions** — the full standard library: trigonometry, `pow`, `sqrt`, `ln`,
`log`, `exp`, `min`, `max`, `norm`, `cross`, `len`, `concat`, `str`, `chr`,
`ord`, `lookup`, `search`, `rands`, the `is_*` predicates, `version`,
`version_num`

**Other** — `include`, `use`, `assert`, `echo`, legacy `assign()`

## Behaviour worth pinning down

These are the places where an implementation can differ subtly. BetterSCAD
matches OpenSCAD on all of them, and each has a test.

### Assignments are scope-wide

Every assignment in a scope is evaluated before any geometry statement runs, in
source order. The last assignment to a name wins for the whole scope:

```scad
a = 1;
echo(a);    // 2
a = 2;
```

But assignments still evaluate in order, so an earlier read sees the earlier
value:

```scad
a = 1;
b = a;      // b is 1
a = 2;
echo(b, a); // 1, 2
```

### A bare block is not a scope

Braces that belong to something — a module call's children, `if`, `for`, `let`,
a module body — are a scope, and keep their names to themselves. A bare `{ … }`
written as a statement on its own is not: what it assigns belongs to the scope
around it.

```scad
{ size = 4; }
cube(size, center = true);   // a 4 mm cube

translate([10, 0, 0]) { t = 3; }
echo(t);                     // undef — translate's braces are a scope
```

A block disabled with `*` lends nothing, as though it were commented out. The
one thing a bare block does bound is [`negative()`](#negative) — its reach, not
its names.

### `$`-variables are dynamically scoped

```scad
$depth = 1;
plain   = 1;
module inner() { echo($depth, plain); }
module outer() { $depth = 2; plain = 2; inner(); }
outer();    // 2, 1
```

`$depth` follows the call chain. `plain` resolves where `inner` was *defined*.

### `^` binds tighter than unary minus

`-2 ^ 2` is `-4`. Exponentiation is right-associative: `2 ^ 3 ^ 2` is `512`.

### `PI` is the only built-in constant

`PI` resolves below every user scope, so a script may shadow it:

```scad
echo(PI);   // 3.14159
PI = 3;
echo(PI);   // 3
```

There is no `E`, and **no `inf` or `nan` identifiers**. Those values exist, but
you produce them arithmetically:

```scad
echo(1/0, -1/0, 0/0);   // inf, -inf, nan
```

Defining `inf`/`nan`/`E` as identifiers would be a language extension, and would
need a legacy downgrade path under the rule below — so BetterSCAD does not.

### `text()` aligns against font metrics, not ink

`valign` is measured against the font's ascender/descender band, not the ink of
the particular string. So `text("Ag")` and `text("xx")` receive the same
vertical offset, and a line of text does not jump when you type a descender.

| `valign` | Places at y = 0 |
| --- | --- |
| `"baseline"` (default) | the baseline |
| `"top"` | the ascender line |
| `"center"` | the midpoint of the descender..ascender band |
| `"bottom"` | the descender line |

Because the band includes the full descent, centred text with no descender —
`text("ABC", valign = "center")` — sits very slightly above the visual middle of
its own ink. That is correct, and it is what keeps a run of text steady as its
characters change.

`halign` shifts by the advance width, which includes the trailing sidebearing,
for the same reason.

The `font` argument is `"Family"`, or `"Family:style=Style"` for anything other
than Regular. The app's **Fonts** dialog previews each face in its own typeface
and shows the exact snippet, with Copy and Insert buttons, so the spelling never
has to be guessed.

### `round()` rounds half away from zero

`round(2.5)` is `3`, `round(-2.5)` is `-3`. (JavaScript's `Math.round` would
give `-2`.)

### Trig snaps to exact zero

`sin(180)` is exactly `0`, not `1.2e-16`. Without this, float noise propagates
into every downstream polygon and shows up as non-planar faces and failed
booleans.

### `search()` with the default `num_returns_per_match`

A miss contributes nothing to the result. That is what makes `search` usable for
filtering, but it means you cannot compare result length to needle length to
detect misses.

### `rands()` seeding

Seeded sequences use mt19937, the same core generator OpenSCAD seeds, so results
are reproducible and principled. Exact parity with OpenSCAD's distribution
mapping is not claimed.

## Extensions

Every extension has a defined downgrade path to plain `.scad`, enforced at role
registration and implemented in `transpile.ts`. `is_range()` is the one
exception, and is called out as such below.

Two rules govern what the export looks like. A one-liner is rewritten in place.
Anything larger becomes a **generated module**, named `__<shape>` and defined
once however many times it is used, so the exported file keeps the shape of the
file that produced it. A generated name that the source already declares gets a
numbered suffix rather than shadowing it.

| Extension | Downgrade |
| --- | --- |
| [`negative()`](#negative) | `difference()` around the scope |
| [`cube(r)` / `square(r)`](#cuber-and-squarer) | module: a hull of corner spheres or circles |
| [`cube(chamfer)` / `square(chamfer)`](#cubechamfer-and-squarechamfer) | module: a hull of three boxes or two rectangles |
| [`cube(centerxy)`](#cubecenterxy) | module: the box moved by half its width and depth |
| [`cylinder(chamfer)`](#cylinderchamfer) | module: a revolve of the same profile |
| [`linear_extrude(ease)`](#linear_extrudeease) | module: a stack of short straight extrusions |
| [`text(radius)`](#textradius) | module: per-glyph `text()`, with the widths measured in |
| [`polygon(r)`](#polygonr) | module: the same points with each corner replaced by an arc |
| [`regular_polygon()`](#regular_polygon) | module: `circle()` with `$fn = sides`, or the same arcs when rounded |
| [`thread()`](#thread) | module: the same profile swept up a twisted extrusion |
| [`gear()`](#gear) | module: the same involute profile, extruded |
| [Loose-number transforms](#loose-number-transforms) | components collected into a vector |
| [Single-axis transforms](#single-axis-transforms) | the stock call with zeros in the other slots |
| [`center()`](#center) | `translate()` by the moves it measured, spliced into the same list |
| [C-style statement `for`](#c-style-statement-for) | bounded range `for` with the condition as a guard |
| [`is_range()`](#is_range) | none — left as written |

### `negative()`

Turns anything inside it into negative space. It is carved out of everything
else in the same scope, so the holes can sit next to the thing they go through:

```scad
union() {
  plate();
  boss();
  negative() cylinder(h = 20, r = 5);   // cuts BOTH plate() and boss()
}
```

**Scope is the enclosing braces.** A negative reaches exactly as far as the
`{ … }` block, module body, or top level it is written in — never further. It is
global only when written at the top level.

That boundary is about what a negative cuts, not about names. A bare block still
lets its variables out, as OpenSCAD does, so a cutter outside the block can use a
size set inside it — and the export keeps that true, lifting such assignments
out of the `difference()` it writes.

Wrappers that are *not* scopes are transparent to it: `translate`, `rotate`,
`color`, `if`, `for` and `let` pass the negative through to the enclosing scope,
carrying their transforms with it. So these two cut identically:

```scad
union() {
  cube(10);
  translate([5, 0, 0]) negative() cube(10);   // bubbles out to the union
}

union() {
  cube(10);
  negative() translate([5, 0, 0]) cube(10);   // written at the scope directly
}
```

Adding braces makes the wrapper a scope, which contains the negative:

```scad
union() {
  cube(10);
  translate([5, 0, 0]) { negative() cube(10); }   // cuts nothing; warns
}
```

A module body is always a scope, braced or not, so a `negative()` inside a
module can never reach out and cut its caller. A negative that reaches its scope
with nothing to cut produces no geometry and reports a warning.

**Downgrade:** the enclosing scope is rewritten as
`difference() { union() { …siblings… } …negatives… }`, with each cutter keeping
the wrappers it was written under. Geometry is identical — the round trip is
covered by tests for every nesting case above.

### C-style statement `for`

Stock OpenSCAD allows `for (i = 0; i < n; i = i + 1)` only inside list
comprehensions. BetterSCAD also accepts it as a statement.

**Downgrade:** rewritten as a bounded range `for` with the condition as a guard,
and the original is preserved in a comment. This is exact only for the common
`i = start; i < limit; i = i + step` shape, so the export reports it.

### `cube(r)` and `square(r)`

The corner radius lives on the shapes themselves rather than in a second pair of
names. `cube(size, center, r)` and `square(size, center, r)` are the stock
primitives with one argument added:

```scad
square([30, 20], r = 5);              // 30 x 20, corners of radius 5
square(20, center = true, r = 4);     // a 20 x 20 square about the origin
cube([40, 30, 12], r = 3);
cube(10, true, 2);                    // positionally: size, center, r
```

**`r` is the third argument, after `center`.** `cube(10, true)` has meant one
thing since OpenSCAD was written and still does, so the radius takes the slot
after it rather than in front. Named arguments avoid the question.

`r` defaults to `0`, and at `0` these *are* the stock primitives: the call is
not reported as an extension and the file exports byte for byte. A file only
becomes a BetterSCAD file once it actually rounds something.

`r` is clamped to half the shortest side, with a warning — beyond that there is
no straight section left to round. At exactly half, the corners meet and the
shape is a stadium (2D) or a capsule (3D).

`cube(r = …)` rounds every edge. For a box with rounded sides and a flat top,
extrude a rounded square instead:

```scad
linear_extrude(height = 16) square([44, 30], r = 6);
```

Both are built as the hull of their corner primitives, which *is* the Minkowski
sum of the box and a disc or sphere, without the cost of computing one. The
resolution of the rounding follows `$fn`/`$fa`/`$fs` as usual.

**Downgrade:** a generated module using the same hull — and nothing at all when
`r` is absent, because there is nothing to rewrite.

**Replaces `rounded_square()` and `rounded_cube()`**, which are gone. Calling
either reports an error naming the argument to use instead.

### `cube(chamfer)` and `square(chamfer)`

`chamfer` cuts every edge flat at 45 degrees, where `r` rounds it — the same word,
meaning the same thing, as on `cylinder()`:

```scad
cube([44, 30, 16], chamfer = 3);      // every edge cut back by 3
square([44, 28], chamfer = 6);        // every corner cut off
```

It is how far the cut reaches back from the edge along each face. Give `r` or
`chamfer`, not both: a call with both gets a warning and uses `r`. `chamfer = 0`
is the stock primitive, exported byte for byte. It is clamped to half the
shortest side, with a warning.

For printing the flat cut is often the better edge: a 45° chamfer needs no
support where a round on a bottom edge does, and one along the base takes up the
first layer squashing out.

It is exact — three boxes (or two rectangles), each full size along one axis and
inset by the chamfer across the others, hulled — so it is the size you gave and
nothing about it depends on `$fn`. A negative `r` has never rounded anything; it
now warns, and suggests `chamfer`.

**Downgrade:** the same hull, in the generated module `cube(r)` uses.

### `cube(centerxy)`

`center = true` centres a cube on every axis, which sinks half of it below the
grid. `centerxy = true` centres it on X and Y only and leaves its base on Z = 0,
the way a part sits on a print bed:

```scad
cube(20, centerxy = true);                       // -10..10 across, 0..20 up
cube([40, 30, 6], r = 2, centerxy = true);       // with r, too
translatez(6) cube([20, 14, 10], centerxy = true); // stacks on the one below
```

`center` keeps its stock meaning, and wins when both are given — it already
centres X and Y. `centerxy` is the fourth argument, after `size`, `center` and
`r`, so older calls keep their meaning; write it by name. It is for `cube()`
only: spheres, cylinders, threads and gears are already centred on their axis,
and their own `center` moves only Z.

**Downgrade:** a generated module that moves the box by half its width and
depth — the same one `cube(r)` uses.

### `cylinder(chamfer)`

The rim at either end of a cylinder, eased:

```scad
cylinder(h = 24, r = 10, chamfer = 3);                       // both ends, cut flat
cylinder(h = 24, r = 10, chamfer2 = 6);                      // top only
cylinder(h = 24, r = 10, chamfer = 3, edge_style = "round"); // rounded instead
cylinder(h = 24, r1 = 14, r2 = 6, chamfer = 2.5);            // on a taper
```

`chamfer` sets both ends; `chamfer1` and `chamfer2` override the bottom and the
top. **They are numbered the way `r1` and `r2` already are** — 1 is the bottom,
2 is the top — because this module has one convention for "both, or each" and a
second one would have to be remembered separately.

`edge_style` is `"chamfer"` (the default), a straight cut, or `"round"`, the
true arc tangent to both the wall and the end face. One argument rather than two
shapes, because it is one construction: the tangent points are the same either
way, and the chamfer is the chord across the arc.

Chamfer is the default because it is what a broken edge is usually for —
stopping a printed part from cutting a hand, and keeping the first layer from
lifting. A flat cut does both, with fewer facets than an arc. A round is the
deliberate choice, so it is the one you ask for.

It is exact on a cone as well as a cylinder. On a taper the corner is not a
right angle, so the arc meeting both edges is not a quarter circle; the profile
is solved for the actual angle rather than assumed to be square.

A chamfer larger than the end it eases is clamped to fit, with a warning. With no
chamfer — or `chamfer = 0` — this is the stock primitive, exported byte for byte;
zero takes the same branch in the engine and in the generated module, so it is
one shape rather than two that merely measure the same.

**Downgrade:** a generated module that revolves the profile, and nothing when no
chamfer is given.

### `linear_extrude(ease)`

A tapered extrusion that curves into its ends rather than running dead straight:

```scad
linear_extrude(height = 30, scale = 0.3, ease = 1) circle(12);        // S-curve
linear_extrude(height = 30, scale = 0.3, ease = [1, 0]) circle(12);   // base only
linear_extrude(height = 30, scale = 0.3, ease = 0) circle(12);        // stock
```

`ease` only means anything alongside `scale`. It shapes *how* the profile gets
from the bottom size to the top one, so with nothing to taper there is no path
to bend.

The profile is a cubic, written as the straight line plus a correction hung off
each end:

```
f(t) = t − bottom·t(t−1)² − top·t²(t−1)
```

That form is worth preferring over the Hermite basis it came from, because it
puts the important property where it can be read off: at `ease = 0` both
corrections vanish and `f(t) = t`. The straight taper is not approximated by the
eased one, it **is** the eased one, so the argument can be added to an existing
model and turned up from zero without the shape jumping at the moment it is
written. At `ease = 1` both ends flatten and the result is the smoothstep
`3t² − 2t³`.

`[bottom, top]` eases each end independently, which is the case worth having.
`[1, 0]` leaves the base vertical and curves away into the top — a column
growing out of a slab, which is the shape a fillet makes. A single number does
both ends.

Values are clamped to `0`–`1`, with a warning. The bound is not arbitrary: a
cubic rising from 0 to 1 is monotonic while both end tangents lie in `[0, 3]`,
and past that the profile folds back and builds the extrusion inside out. There
is no useful reading of that, so it is refused rather than rendered.

The taper is what bends. `twist` stays linear through it, because they answer
separate questions and one argument that quietly bent both could not be used for
either on its own.

`Manifold.extrude` interpolates its scale linearly and offers no hook, so the
curve is built as a stack of `slices` short extrusions — each straight, each
starting where the last one stopped. That is also exactly what the generated
`.scad` module does, which is the point: the two agree because they are the same
construction, not because two implementations were kept in step by hand. It goes
as far as where the `center` offset is applied — folded into each segment rather
than applied to the union afterwards, because the union merges the coplanar
faces where segments meet and merging is decided on the coordinates it is given.
Translating afterwards produced a mesh that differed from the export's by a few
triangles on an identical solid.

An eased extrude defaults to 48 slices, where a straight one uses 1 and pays
nothing. The named spellings `"none"`, `"in"`, `"out"` and `"in_out"` also bind,
resolved inside the generated module as well as the engine so that a computed
argument behaves like a literal one.

### `text(radius)`

Lays a line of writing on a circle rather than a straight baseline:

```scad
text("BETTERSCAD", size = 5, radius = 20, halign = "center");
text("BATTERY CAP", size = 5, radius = 22, halign = "center",
     start = 270, facing = "in");
```

`start` is the angle the run begins at, in degrees, and defaults to `90` — the
top. `facing` is `"out"` (default), letters standing away from the centre, or
`"in"`, letters facing it; the far side of a dial wants `"in"` so the words stay
the right way up.

`halign` keeps its meaning, measured around `start` instead of around x = 0, and
`valign` still shifts the baseline — which out here moves it towards or away
from the centre.

Letters are spaced by their real widths, so an `i` takes less arc than an `M`.
Each is placed at the middle of its own width and turned to the tangent. **The
letters themselves are not bent**, so a tight circle with large text shows gaps
at the cap line; more radius or less size is the fix. Bending the outlines would
look better and could only ever be exported as raw polygons, which is the trade
this declines.

A radius of zero is an error, and `radius` cannot be combined with a vertical
`direction`.

**Downgrade:** a generated module placing each glyph with its own `text()` call.
OpenSCAD has no way to measure a glyph — `textmetrics()` is not in the 2021.01
release — so the widths are measured when the file is written and carried into
it as a table. Size, spacing, radius, start and even the string stay live in the
exported file; only the measurements are fixed.

Because it needs measuring, **saving as `.scad` needs the font loaded**. Without
it the export refuses and says so, rather than writing the text in the wrong
places. The command line takes `--font` as it already does for rendering.

### `polygon(r)`

`polygon(points, paths, convexity, r)` is the stock `polygon()` with one
argument added: a radius for its corners, so that not every polygon has to be
sharp.

```scad
polygon([[0, 0], [40, 0], [20, 25]], r = 4);        // a triangle, corners eased
polygon(outline, holes, r = 1.5);                   // every path rounded, holes too
```

**`r` is the fourth argument, after `convexity`.** Named is clearer.

Every corner is replaced by an arc tangent to both of its sides. A reflex
corner is rounded the other way, as a fillet; a straight-through vertex has no
corner and is left where it is; a repeated point is dropped.

**Where the radius does not fit, the corner takes the largest that does.** Two
neighbouring corners share the side between them, and a side is split between
the two in proportion to what each asks for — a sharp corner next to a blunt
one gets most of it rather than half. Each corner still meets both of its sides
tangentially; it is only smaller. One warning names the smallest radius any
corner was reduced to. For a rectangle this is the same rule `square(r)` uses:
half the shortest side.

`r` defaults to `0`, and at `0` this *is* the stock primitive: nothing is
reported as an extension and the file exports byte for byte. The resolution of
the arcs follows `$fn`/`$fa`/`$fs` as a circle's does.

**Downgrade:** a generated module that builds the same points — the same
corner arithmetic, written in OpenSCAD — and calls `polygon()` on them.

### `regular_polygon()`

`regular_polygon(sides, length, r)` — an equilateral polygon described the way
you would measure one, by the length of a side rather than by a radius:

```scad
regular_polygon(6, 10);          // a hexagon whose every side is 10
regular_polygon(6, 10, r = 2);   // the same hexagon with its corners rounded
```

Fewer than three sides cannot close a shape, and a side length of zero or less
has no shape to describe; both are errors rather than an empty result.

`r` rounds the corners exactly as [`polygon(r)`](#polygonr) does. Every corner
is alike, so the largest radius that fits is the apothem, where the straight
sides vanish and the shape is a circle; anything past it is clamped there with
a warning.

**Downgrade:** a generated module wrapping `circle($fn = sides)` at the
circumradius `length / (2 * sin(180 / sides))`, or, with `r`, handing the same
vertices to the `polygon(r)` module.

### `thread()`

`thread(d, pitch, h)` — a helical screw thread, described the way a fastener is:
the diameter across the crests and how far one turn advances. An M8 bolt is
`d = 8, pitch = 1.25`. There is no table of standard sizes to look a name up in.

```scad
thread(d = 8, pitch = 1.25, h = 20);   // an M8 threaded rod
```

The thread is right-handed, single start, and sits on a solid core, so this is
already a rod rather than something to wrap around a shaft.

`internal = true` builds **the solid to subtract**, not the nut — so the hole
goes where the hole is:

```scad
union() {
  cylinder(h = 8, r = 7);
  negative() thread(d = 8, pitch = 1.25, h = 8, internal = true);
}
```

The bolt above screws into that. The two are the same construction with one
number changed — `clearance` grows the internal thread and
nothing else, so a bolt always measures the `d` you asked for. The clearance is
uniform rather than merely radial: the female groove is wider across the flanks
as well as deeper, which is what actually lets the pair turn. Setting it to `0`
gives a geometrically exact pair, which will not assemble in any real material.

Left out, `clearance` follows the pitch: `min(0.4, 0.32 × pitch)`. That is `0.4`
for M8 and coarser — the loose fit an FDM print needs — and `0.32` for M6,
`0.26` for M5, `0.22` for M4 and `0.16` for M3. It shrinks on fine threads
because it has to: past about `0.38 × pitch` the turns of the groove run into
each other and close it up, so a fixed default would make every small thread an
error. Set it yourself to tune for your printer.

`chamfer` (default `true`) shapes the ends, in opposite directions for the two
kinds. An external thread tapers in, so its first turn runs out instead of
ending in a knife edge that will not print. An internal one flares into a
countersink, which is what lets a bolt start square rather than cross-threading.
Turn it off for a thread that continues into adjoining geometry.
`chamfer1` and `chamfer2` shape one end each — 1 is the bottom and 2 the top, as
on `cylinder()` — and either overrides `chamfer` for its own end, so
`chamfer2 = false` gives a bolt that tapers at its tip and stays square where it
meets the head.

#### Tooth shape: `profile`, `crest`, `root`, `depth`

`profile` picks the tooth. `"iso"` (the default) is the metric V: 60° flanks, a
crest an eighth of the pitch wide, about 0.54 × pitch deep. `"trapezoid"` is the
broad tooth of a leadscrew or a jar: 30° flanks, half the pitch deep, crest and
root flats each about 0.37 of the pitch wide (ISO 2904). `"square"` stands its
flanks straight up and makes the tooth half the pitch.

`crest` shapes the tip of the tooth and `root` the bottom of the groove —
`"flat"` (the default) or `"round"`, an arc tangent to both flanks that keeps
the diameter where it was. `root` follows `crest` unless given, so
`crest = "round"` rounds both: a knuckle thread, the kind on bottles and jar
lids. `depth` overrides how far the tooth stands out, and `angle` the included
flank angle (`60`, `30` or `0` by profile; `angle = 90` gives 45° flanks that
print standing up without support).

```scad
thread(d = 16, pitch = 4, h = 24, profile = "trapezoid");                 // Tr16 × 4 leadscrew
thread(d = 40, pitch = 4, h = 10, profile = "trapezoid", crest = "round"); // jar neck
thread(d = 20, pitch = 3, h = 12, crest = "round", depth = 1.2);          // coarse, forgiving
thread(d = 20, pitch = 4, h = 16, profile = "square");                    // warns: overhangs
```

A square tooth leaves a flat overhang under every turn, which sags printed
standing up, so it warns; it prints well on its side, and standing up
`"trapezoid"` is the better choice. Clearance offsets every one of these shapes
evenly — flanks, flats and arcs alike — so a bolt and its `internal = true` hole
fit whatever the tooth. A depth deeper than the flanks allow, or too shallow to
fit a rounded crest and root, is an error.

A thread that names none of `profile`, `crest`, `root` or `depth` is built
exactly as it always was. The new arguments come after `segments`, so a call
that passes its arguments by position still means what it did.

#### Everything else

`center` behaves as it does for `cylinder()`. `segments` is the number of facets
per turn: it follows `$fn`/`$fa`/`$fs` but never drops below 24, because a
coarse circle is merely faceted while a coarse helix stops being a thread at
all. A thread dense enough to be slow says so rather than just being slow.

A pitch too coarse for the diameter, or a clearance large enough to close the
groove up, are errors rather than a shape that is quietly not a thread.

**Downgrade:** a generated module sweeping the same profile up the same twisted
extrusion.

### `gear()`

`gear(m, teeth, h)` — an involute spur gear, described the way a gear is: a
tooth size, a count, and a thickness.

```scad
gear(m = 2, teeth = 20, h = 6);   // pitch circle 20, tip circle 22
```

`m` is the **module** — millimetres of pitch diameter per tooth — and it is the
only number a pair has to agree on, along with `pressure_angle`. The pitch
circle is `m * teeth / 2`; two gears run at the sum of their pitch radii, and
nothing else has to be arranged:

```scad
gear(m = 2, teeth = 20, h = 6);
translate(2 * (20 + 22) / 2, 0) rotate([0, 0, 180 - 180 / 22])
  gear(m = 2, teeth = 22, h = 6);
```

They mesh because the flanks are involutes of the base circle, which roll
against each other at a constant ratio wherever they happen to touch. Nothing
depends on the two being cut as a set, which is why there is no pairing step
here and why a gear from one file meshes with a gear from another.

`internal = true` builds **the solid to subtract** for a ring gear, so the ring
can be written where the ring is:

```scad
union() {
  cylinder(h = 6, r = 54);
  negative() gear(m = 2, teeth = 48, h = 6, internal = true);
}
```

A 20-tooth pinion runs inside that, at `2 * (48 - 20) / 2` from its centre, and
turns the same way rather than the opposite way. Internal and external are one
construction with one number flipped: the tip and the root trade places, because
a ring gear's teeth point inward, and the tooth takes the backlash the external
one gives up. The same involute at the same angles describes both.

`clearance` (default `0.2`) is the backlash — the play between a meshing pair,
measured around the pitch circle. Unlike a bolt and its nut neither gear is the
male one, so each gives up half of it and any two open the whole of it between
them. `0` gives an exact pair, which touches and will not turn.

`helix` (default `0`) gives a helical gear, quieter and stronger because a tooth
comes into contact gradually rather than all at once. Positive is right-handed,
and **an external pair takes opposite hands** — `helix = 20` runs against
`helix = -20` — because the two turn opposite ways. An internal pair takes the
same hand, because it does not.

`pressure_angle` (default `20`; 14.5 is the older standard) and `center`, which
behaves as it does for `cylinder()`, round the shape out. `segments` is the
facet count for a full turn: it follows `$fn`/`$fa`/`$fs` but never falls below
four per tooth, because the feature a gear has to resolve is the tooth and not
the circle the teeth sit on.

Below the base circle the flank runs radially in to the root rather than
following the trochoid a real cutter sweeps. Nothing meshes that far down on an
ordinary pair, but the difference is material a cutter would have taken away, so
below about eight teeth a large mate can reach past the base circle and find it.
Raise `clearance`, `teeth` or `pressure_angle` if a small pinion binds.

Fewer than three teeth, a clearance that eats the tooth, or a tooth count so low
at so wide a pressure angle that the tooth comes to a point before its tip, are
errors rather than a shape that is quietly not a gear.

**Downgrade:** a generated module building the same involute profile and
extruding it the same way.

### Loose-number transforms

`translate`, `rotate` and `mirror` also take their components as separate
numbers, for when the brackets are just noise:

```scad
translate(10, 5, 2) cube(4);     // same as translate([10, 5, 2])
rotate(0, 0, 90) cube(4);        // same as rotate([0, 0, 90])
mirror(1, 0, 0) cube(4);         // same as mirror([1, 0, 0])
translate(10, 5) cube(4);        // z defaults to 0
```

Stock spellings are untouched. `rotate(a, v)` is still the axis rotation, and a
single argument still means what it always did — the loose form only applies from
the second argument onwards.

**Downgrade:** the numbers are collected back into a vector. Exact.

### Single-axis transforms

One call per axis, so the axis is named rather than counted out in commas:

| | | |
| --- | --- | --- |
| `translatex(d)` | `translatey(d)` | `translatez(d)` |
| `rotatex(a)` | `rotatey(a)` | `rotatez(a)` |
| `mirrorx()` | `mirrory()` | `mirrorz()` |

```scad
translatex(20) rotatez(45) cube(4);
mirrorx() part();                    // flipped across the YZ plane
```

The mirrors take no argument: they name a plane, not a distance.

**Downgrade:** `translatex(d)` becomes `translate([d, 0, 0])`, `mirrorz()`
becomes `mirror([0, 0, 1])`, and so on. Exact.

### `center()`

Lines things up. Everything inside the braces after the first statement is
moved so its bounding box is centred on the first statement's, on the axes the
name says: `center()` on all three, `centerx()`, `centery()`, `centerz()` on
one, `centerxy()` on two — the usual want for something sitting on top of
something else, since it keeps the height.

```scad
centerxy() {
  cube([40, 30, 4]);                       // the anchor: never moves
  translatez(4) linear_extrude(2) text("hi", halign = "center", valign = "center");
}
```

**It moves and does not group.** The children land in whatever encloses the
call exactly as if it were not there, so the classic booleans see them as
their operands:

```scad
difference() center() { boss(); cube([30, 3, 3]); }   // a slot through the middle
hull() centerxy() { plate(); translatez(20) sphere(5); }
```

Two things follow from that. A `negative()` inside reaches the scope around the
call, because the braces group nothing; `difference() center() { … }` is the
scoped form. And the braces are still a scope for *names*, as any module call's
are: an assignment inside stays inside.

**Each statement is one thing.** A `for` loop is measured and moved as a whole,
`children()` moves every child together, and a bare `{ … }` block moves as one.
A `*` statement is not there; a `%` or `#` one is measured as the shape it
shows. Measurement is `get_size()`'s: the real geometry, through transforms and
booleans, built once and reused by the render. Flat shapes have no height, so
`centerz()` leaves them alone.

One thing alone has nothing to be centred on; it stays put, with a warning
pointing at `center = true`. A file with its own `module center` keeps it.

**Downgrade:** OpenSCAD cannot measure, so each move is written as a
`translate()` by the distance measured, spliced into the list the call was in,
with the call in a comment:

```scad
difference() {
  cube([40, 30, 10]);
  translate([20, 15, 0]) /* centerxy() */
    cylinder(h = 30, r = 3, center = true);
}
```

The moves are fixed at the parameters the file was saved with, like a
`get_size()` value. A call that moves things differently from run to run — one
inside a module, centring on that module's argument — has no single move to
write, and the export refuses and names the line. An assignment inside the
braces is written as a `let()` on each statement that could see it, so it stays
theirs. Where the splice lands somewhere that holds one statement — the body of
an `if`, a `for`, a `let` or a module — it is braced into one, which bounds a
`negative()` written in there where the evaluator did not; the geometry is the
same.

### `is_range()`

A type predicate for range values, matching the other `is_*` functions.

**Downgrade:** none — this is the one extension without a way back. Calls are
left as written and evaluate to `undef` in stock OpenSCAD, and you are *not*
warned about it on export, so avoid it in files you intend to share.

## Limits

Deliberate guards against a runaway script taking down the tab:

| Limit | Default |
| --- | --- |
| Module / function recursion depth | 200 |
| Scene nodes | 250,000 |
| `for` iterations from one range | 1,000,000 |
| C-style loop iterations | 1,000,000 |
| Diagnostics per compile | 500 |

Each reports a clear error rather than hanging.

## Not implemented

- **Third-party libraries** (BOSL2, MCAD) are deferred past v1. They lean on
  deep recursion and large list comprehensions; they may well work, but they are
  not tested and not supported yet.
- **`textmetrics()`** — a development-snapshot function, not in the 2021.01
  release.
- **`surface()` with image heightmaps in the CLI** — works in the browser, which
  has an image decoder; the CLI reports a clear error rather than pulling in an
  image codec.
