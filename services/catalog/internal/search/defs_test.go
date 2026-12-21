package search

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

// The service embeds copies of the index definition and the script; the originals in db/nosql are the
// ones the schema checks exercise. The copies must not drift.
func TestEmbeddedDefinitionsMatchTheSchemaDirectory(t *testing.T) {
	_, file, _, _ := runtime.Caller(0)
	dir := filepath.Join(filepath.Dir(file), "..", "..", "..", "..", "db", "nosql", "opensearch")
	for _, name := range []string{"products.json", "product_apply.painless"} {
		original, err := os.ReadFile(filepath.Join(dir, name))
		if err != nil {
			t.Skipf("schema directory not available (%v): the drift check needs the repository", err)
		}
		copied, err := defs.ReadFile("defs/" + name)
		if err != nil {
			t.Fatal(err)
		}
		if string(original) != string(copied) {
			t.Errorf("defs/%s differs from db/nosql/opensearch/%s: copy it again", name, name)
		}
	}
}

func TestDefinitionIsStrictAndRouted(t *testing.T) {
	d, err := Definition()
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := d["_comment"]; ok {
		t.Fatal("the comment is not part of the index body")
	}
	m := d["mappings"].(map[string]any)
	if m["dynamic"] != "strict" || m["_routing"].(map[string]any)["required"] != true {
		t.Fatalf("mapping must be strict and routed: %v", m)
	}
	if Script() == "" {
		t.Fatal("empty script")
	}
}

func TestPermanentRefusals(t *testing.T) {
	for status, want := range map[int]bool{400: true, 413: true, 422: true, 401: false, 403: false, 404: false, 408: false, 409: false, 429: false} {
		if got := (&HTTPError{Status: status}).Permanent(); got != want {
			t.Errorf("%d: got %v", status, got)
		}
	}
}
