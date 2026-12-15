package main

import (
	"bytes"
	"errors"
	"testing"
)

type faultingDraftSource struct {
	panicOnScan bool
}

func (drafts faultingDraftSource) scan(int) (draftScanResult, error) {
	if drafts.panicOnScan {
		panic("private token and /home/local-user")
	}
	return draftScanResult{}, errors.New("private token and /home/local-user")
}

func (faultingDraftSource) read(string, int64, int) (draftChunk, error) {
	panic("not used")
}

func TestRuntimeControlFaultsOmitPrivateDetails(t *testing.T) {
	payload := []byte(`{"operation":"workspace.draft_scan","version":1}`)
	for _, test := range []struct {
		drafts faultingDraftSource
		want   string
	}{
		{faultingDraftSource{}, `{"code":"EXECUTOR_GUEST_DRAFT_FAULT"}`},
		{faultingDraftSource{panicOnScan: true}, `{"code":"EXECUTOR_GUEST_CONTROL_PANIC"}`},
	} {
		response := handleRuntimeControlRequest(payload, &runtimeController{drafts: test.drafts})
		if !bytes.Equal(response, []byte(test.want)) {
			t.Fatalf("expected fixed code %s", test.want)
		}
	}
}

func TestGuestRoutinePanicReturnsFixedFaultOnce(t *testing.T) {
	done := make(chan struct{})
	go func() {
		defer close(done)
		defer recoverGuestRoutine(guestEgressPanic)
		panic("private tunnel token")
	}()
	<-done
	payload := []byte(`{"operation":"runtime.inspect","version":1}`)
	controller := &runtimeController{}
	if response := handleRuntimeControlRequest(payload, controller); !bytes.Equal(response,
		[]byte(`{"code":"EXECUTOR_GUEST_EGRESS_PANIC"}`)) {
		t.Fatal("expected fixed egress panic code")
	}
	if response := handleRuntimeControlRequest(payload, controller); !bytes.Contains(response, []byte(`"inspection"`)) {
		t.Fatal("subsequent requests must dispatch normally")
	}
}
