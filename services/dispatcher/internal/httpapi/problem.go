package httpapi

import (
	"encoding/json"
	"net/http"
)

// problem writes an RFC 9457 problem document.
func problem(w http.ResponseWriter, status int, code, detail string) {
	w.Header().Set("Content-Type", "application/problem+json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]any{"type": "https://commerceos.dev/problems/" + code,
		"title": http.StatusText(status), "status": status, "code": code, "detail": detail})
}
