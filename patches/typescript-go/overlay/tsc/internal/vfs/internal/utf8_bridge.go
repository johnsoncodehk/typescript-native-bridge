package internal

import (
	"strings"
	"unicode/utf8"
)

// validUTF8 is the text that Node.js reads from the bytes of a file: U+FFFD
// stands for each sequence that is not UTF-8. The client reads the same file and
// counts its places in UTF-16, so both sides need the same characters.
func validUTF8(s string) string {
	if utf8.ValidString(s) {
		return s
	}
	var b strings.Builder
	b.Grow(len(s))
	for len(s) > 0 {
		r, size := utf8.DecodeRuneInString(s)
		if r == utf8.RuneError && size == 1 {
			// The bytes that begin a character and do not end it are one sequence.
			for size < len(s) && !utf8.FullRuneInString(s[:size+1]) {
				size++
			}
		}
		b.WriteRune(r)
		s = s[size:]
	}
	return b.String()
}
