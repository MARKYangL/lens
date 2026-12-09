#!/bin/sh
# Builds src/nn/cpu.c into WebAssembly: cpu.wasm (one thread) and cpu-mt.wasm (shared memory, for
# several workers in a cross-origin-isolated page). Needs clang and wasm-ld (LLVM 15 or later).
set -e
cd "$(dirname "$0")/../src/nn"
FLAGS="--target=wasm32 -O3 -msimd128 -nostdlib -fno-builtin -ffast-math -Wl,--no-entry -Wl,--import-memory -Wl,--export=__heap_base -Wl,--strip-all"
clang $FLAGS -o cpu.wasm cpu.c
clang $FLAGS -matomics -mbulk-memory -Wl,--shared-memory -Wl,--max-memory=1073741824 -o cpu-mt.wasm cpu.c
ls -l cpu.wasm cpu-mt.wasm
