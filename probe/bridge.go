// Built as an additional file in Magpie's provider package, only in the helper.
package provider

import (
	"os"
	"time"
)

// Read the same normalized providers as the app, without starting account
// discovery or asking any vendor to refresh its model list.
func SavedRelays() ([]Provider, error) {
	data, err := os.ReadFile(Path())
	if os.IsNotExist(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	saved, err := parseOwn(data)
	if err != nil {
		return nil, err
	}
	if saved.timed {
		now := offClock()
		wakeKeysDue(saved.own, now)
		wakeProvidersDue(saved.own, now)
	}
	return ordered(saved.own, saved.order), nil
}

// Each invocation runs one model in a separate process. The installed Magpie
// keeps its own timeout.
func SetModelCheckWait(wait time.Duration) {
	testWait = wait
}

func (p Provider) CodexCheckProtocol() Protocol {
	return clientProto(ClientCodex, p.Speaks())
}
