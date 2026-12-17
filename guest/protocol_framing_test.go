package main

import (
	"bytes"
	"io"
	"testing"
)

func TestControlFrameDistinguishesCleanEOFAndTruncation(t *testing.T) {
	cases := []struct {
		wire []byte
		want error
	}{
		{nil, io.EOF},
		{[]byte{0, 0, 0}, io.ErrUnexpectedEOF},
		{[]byte{0, 0, 0, 2}, io.ErrUnexpectedEOF},
		{[]byte{0, 0, 0, 2, '{'}, io.ErrUnexpectedEOF},
		{[]byte{0, 0, 0, 2, '{', '}'}, errInvalidFrame},
	}
	for _, candidate := range cases {
		if _, err := readControlFrame(bytes.NewReader(candidate.wire)); err != candidate.want {
			t.Errorf("frame %x: got %v, want %v", candidate.wire, err, candidate.want)
		}
	}
}
