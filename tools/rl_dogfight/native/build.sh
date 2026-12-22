#!/usr/bin/env bash
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
CXX="${CXX:-clang++}"
FLAGS="-std=c++20 -O3 -ffast-math -mcpu=apple-m1 -fPIC -shared -pthread"

echo "Building libdogfight_sim.dylib..."
$CXX $FLAGS "$DIR/dogfight_sim.cpp" -o "$DIR/libdogfight_sim.dylib"
echo "Built $DIR/libdogfight_sim.dylib"

echo "Building libminer_sim.dylib..."
$CXX $FLAGS "$DIR/miner_sim.cpp" -o "$DIR/libminer_sim.dylib"
echo "Built $DIR/libminer_sim.dylib"

echo "Building libmacro_mega_sim.dylib..."
$CXX $FLAGS "$DIR/macro_mega_sim.cpp" -o "$DIR/libmacro_mega_sim.dylib"
echo "Built $DIR/libmacro_mega_sim.dylib"
