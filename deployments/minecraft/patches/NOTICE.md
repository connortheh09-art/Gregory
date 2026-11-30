# Patched dependencies — attribution

`mineflayer-pathfinder+2.4.5.patch` is copied unmodified from
[kolbytn/mindcraft](https://github.com/kolbytn/mindcraft) (`patches/`), applied with
`patch-package`. Mindcraft is MIT-licensed; the license notice is reproduced below and the
patch itself is theirs, not ours. Do not hand-edit it — re-copy it from upstream if it changes.

Changes it makes, in their words/context: a stuck `placing` flag (`if (!placingBlock) { placing = false }`),
a tighter waypoint tolerance (0.35 -> 0.175), releasing jump after placing, and door/lava fixes.

---

MIT License

Copyright (c) 2024 Kolby Nottingham

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
