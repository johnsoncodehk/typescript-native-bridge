// Prints whether the Go runtime interrupts a loop that never yields, that is,
// whether async preemption is on. Run by tools/check-bridge-runtime.mjs.
package main

import (
	"fmt"
	"runtime"
	"sync/atomic"
)

var sink uint64

func main() {
	runtime.GOMAXPROCS(1)
	var other atomic.Bool
	go other.Store(true) // can run only when the loop is interrupted
	x := uint64(1)
	for i := uint64(0); i < 1_000_000_000; i++ {
		x ^= x<<13 ^ i
	}
	sink = x
	fmt.Printf("asyncpreemption=%t\n", other.Load())
}
