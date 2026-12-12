# Skew browser imports

Compile all five files in `html5/` with your application for the JavaScript
target. The HTML Living Standard and its referenced specifications are generated
from pinned WebRef data using `webidl2`.

```skew
var script HTMLScriptElement = document.createScriptElement
script.src = "app.js"
script.type = "module"

var input HTMLInputElement = document.createInputElement
input.value = "hello"
input.setCustomValidity("Please enter a different value")

var canvas HTMLCanvasElement = document.createCanvasElement
canvas.width = 640
canvas.height = 480
var context CanvasRenderingContext2D = canvas.getContext2D
context.fillStyle = "red"
context.fillRect(0.0, 0.0, 100.0, 100.0)
```

Skew calls zero-argument functions without parentheses. Ordinary imported
properties are direct `var` or `const` fields.

`window` and `document` are ordinary constants initialized from
`globalThis.window` and `globalThis.document`, so Skew can shorten their names
when minifying JavaScript.

## Execution contexts

`WEB_CONTEXT` defaults to `WebContext.WINDOW`. Select another context with a
compile-time define:

```sh
skewc --target=js --define:WEB_CONTEXT=DEDICATED_WORKER html5/*.sk app.sk
```

The supported values are `WINDOW`, `DEDICATED_WORKER`, `SHARED_WORKER`, and
`SERVICE_WORKER`. Use the bare enum value in `--define`, as shown above.
All five import files are used in each context.

WebIDL `Exposed` attributes control which interfaces, namespaces, partials,
and members are declared. Globals come from the corresponding global scope,
including inherited members and mixins. Workers have timers, `fetch`, their
own `navigator` and `location`, and context-specific APIs such as dedicated
workers' `postMessage` or service workers' `clients` and `skipWaiting`.
Worker builds reject references to `document`, `window`, `HTMLDocument`, and
other Window-only types. Offscreen canvas helpers remain available in workers.
Union alternatives and dictionary fields referencing unavailable interfaces
are omitted in that context. Identical declarations shared across contexts
are emitted once.

## Files

| File | Contents | Source |
| --- | --- | --- |
| `html5/standard.sk` | HTML, DOM, WebGL 1/2, WebSockets, console, fetch, streams, and the complete dependency specifications | Generated WebRef IDL and CSS metadata |
| `html5/browser.sk` | Window and worker globals, including timers and `fetch` | Generated global scope members and mixins |
| `html5/elements.sk` | 142 typed element factories, creation options, and typed canvas/offscreen context helpers | Generated element metadata and explicit context mappings |
| `html5/javascript.sk` | ArrayBuffer, SharedArrayBuffer, all 12 typed-array families, DataView, and errors | Generated ECMAScript family metadata |
| `html5/runtime.sk` | Promise, optional/nullable values, records, iterator protocols, and type-checking helpers | Handwritten Skew representation adapters |

## Generation

Use Node.js 20 or later:

```sh
npm ci --ignore-scripts
npm run generate
npm run check:generated
```

Dependency versions and archive integrity hashes are pinned in
`package-lock.json`. Generation uses installed package data, needs no network
access, and emits formatted Skew directly. Check formatting independently with:

```sh
~/bin/skew-fmt -l html5 tests/fixtures
```

Compiling the checked-in imports requires neither generation nor npm packages.

The pipeline follows the architecture of
[TypeScript-DOM-lib-generator](https://github.com/microsoft/TypeScript-DOM-lib-generator):

- `tools/generator/model.mjs` parses WebIDL, merges partials and mixins, resolves
  legacy aliases, and loads element and CSS metadata.
- `tools/generator/skew.mjs` includes the configured specifications and the
  complete defining specifications of referenced types, including their
  cross-interface partials. It emits imports and typed union alternatives.
- `tools/generator/conveniences.mjs` emits globals and typed context helpers.
- `tools/generator/exposure.mjs` selects declarations for each execution
  context from WebIDL exposure sets and emits compile-time guards.
- `tools/generator/javascript.mjs` emits ECMAScript families from
  `tools/javascript.json`, since WebIDL references these built-ins without
  defining their methods.
- `tools/overrides.json` contains Skew names, compatibility aliases, and
  explicit context/dynamic-value mappings.
- `tools/generate.mjs` writes the four imports, factory manifest, and coverage
  report. `--check` detects missing or stale outputs without rewriting them.

Update exact dependency versions and the lockfile to update the standards,
then regenerate, review the output and coverage diff, and run the checks.

## Coverage and representations

The full HTML IDL in the pinned snapshot is included. Referenced types are fully
expanded; there are no deferred, empty interface stubs. The current report
covers 37 source sets, including the CSS property metadata. No browser-support
filter is applied: experimental and obsolete declarations remain available.
Actual implementation depends on the browser.

`tools/coverage.json` records source hashes, resolved specifications, declaration
representations, every generated/inherited member, globals, context helpers,
and ECMAScript metadata. Generation fails on unknown types, unsupported member
forms, or any unmapped member. Mixins normally fold into their implementing
interfaces; unimplemented source mixins get non-constructible view types.

Skew representations:

- Specialized factories such as `createScriptElement` return concrete element
  types. They also accept `ElementCreationOptions`. Tags sharing an interface
  use names such as `createH1Element`, `createTbodyElement`, and `createTdElement`.
- Canvas and OffscreenCanvas have `getContext2D`, `getContextBitmapRenderer`,
  `getContextWebGL`, `getContextWebGL2`, and `getContextWebGPU` helpers. Applicable
  helpers accept typed option dictionaries.
- Union inputs produce overloads; union outputs have checked helpers such as
  `FormData.getAsString`, `FileReader.resultAsArrayBuffer`, and
  `HTMLScriptElement.srcAsString`. Truly dynamic data remains available, with
  additional views for common message payloads and WebGL query results.
- Heterogeneous collections use named identity views such as `BlobPart`,
  `FormDataEntryValue`, `CanvasImageSource`, and `XMLHttpRequestBodyInit`.
  Anonymous unions get descriptive, collision-safe names such as `NodeOrString`.
  These views provide `.new`, `.isString`, `.asString`, and other alternatives:

  ```skew
  var parts List<BlobPart> = [BlobPart.new("text"), BlobPart.new(buffer)]
  var blob Blob = Blob.new(parts)
  ```

- Native collections preserve identity and liveness. `HTML.asList<T>(collection)`
  makes a snapshot. Iterator entries use `JSKeyValue<K, V>`.
- Nullable primitive values use `JSNullable<T>`; optional dictionary fields and
  callback parameters use `JSOptional<T>`. Both have `hasValue` and `value`.
  Reference types retain Skew's nullable reference conventions.
- Optional operation arguments have ordinary prefix overloads plus a compact
  `JSOptional<T>` signature for explicit omissions. `JSOptional<T>.none` passes
  native `undefined`; `.new(value)` passes a value unchanged. This avoids an
  exponential number of overloads for APIs with many optional arguments.
- Dictionary factories require inherited required fields and leave optional
  fields absent so browsers apply their WebIDL defaults.
- Variadic arguments can be passed as a List; adapters use `.apply` to spread
  them and preserve the native receiver. Ordinary overloads stay bodyless.
- Enums use native strings with constants such as `SelectionMode.Preserve`.
  Non-union typedefs expand in signatures instead of becoming nominal wrappers.
  IDL 64-bit integer values use `double`; ordinary IDL integers use `int`.
  JavaScript precision limits and Skew integer arithmetic still apply.
- Keywords gain a `Value` suffix, and CSS hyphenated names also have underscore
  spellings alongside camel-case properties.
- When static and instance names conflict, the static method gets a distinct
  name: `Response.fromJSON(value)` creates a response, while `response.json`
  parses its body.

Object type guards use native constructors. Dictionary alternatives are
structural objects and cannot always be distinguished at runtime. ECMAScript
metadata supplies the built-ins needed by these imports, rather than a second
implementation of Skew's standard library.

## Tests

```sh
npm test
npm run check:generated
```

Tests compare small WebIDL inputs in `tests/fixtures/*.idl` with their exact
expected Skew output in matching `.sk` files. Cases cover fields, methods,
optionals, dictionaries, inheritance, mixins, unions, variadics, iterators,
callbacks, globals, console namespaces, and specialized factories/context
helpers, plus execution contexts and exposure-dependent signatures. Optional
`.json` files supply element metadata or case-specific
configuration; `.error.txt` files specify expected generation errors.

Expected output is checked in and compared by the test runner. Tests run
entirely in Node.
`check:generated` separately verifies that the full standards output is current.

## API names

DOM imports use names such as `HTMLDocument`, `HTMLWindow`, `HTMLEvent`,
`HTMLFile`, `HTMLMouseEvent`, `HTMLKeyboardEvent`, `HTMLTouchEvent`,
`HTMLWheelEvent`, and `HTMLPerformance`. `createElementImage` and
`createElementCanvas` alias `createImageElement` and `createCanvasElement`.
`Image.new`, `Audio.new`, and `Option.new` are native constructor helpers.
`WebSocketMessageEvent` aliases the generated MessageEvent view, and
`WebSocketCloseEvent` imports the native CloseEvent.

Constants are available on namespaces such as `Node.ELEMENT_NODE` and
`WebSocket.OPEN`. Typed-array buffers use an `ArrayBufferLike` identity view
for `ArrayBuffer` and `SharedArrayBuffer`.

Standards data comes from [WebRef](https://github.com/w3c/webref), extracted from
the [HTML Living Standard](https://html.spec.whatwg.org/multipage/) and its
referenced specifications. Built-in family metadata follows
[ECMA-262](https://tc39.es/ecma262/multipage/). Dependency licenses are included
with the installed packages.
