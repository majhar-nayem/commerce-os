package cli

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const example = "../../../../examples/recon/reconcile.json"

func TestExampleReconcilesAndReplays(t *testing.T) {
	run, err := Reconcile(example)
	if err != nil {
		t.Fatal(err)
	}
	c := run.Result.Counts
	// 4 orders, 4 captures, 2 payouts, 2 bank lines (see examples/recon/data).
	if c.Items != 12 || c.Variance != 2 || c.Unmatched < 3 {
		t.Fatalf("counts %+v", c)
	}
	statuses := map[string]int{}
	for _, d := range run.Result.Decompositions {
		statuses[d.Status]++
	}
	if statuses["balanced"] != 1 || statuses["awaiting_deposit"] != 1 {
		t.Fatalf("payouts %v", statuses)
	}
	dir := filepath.Join(t.TempDir(), "report")
	if err := run.Write(dir, filepath.Dir(example)); err != nil {
		t.Fatal(err)
	}
	for _, f := range []string{"manifest.json", "items.csv", "findings.csv", "payouts.csv", "open-items.ndjson", "result.json"} {
		if _, err := os.Stat(filepath.Join(dir, f)); err != nil {
			t.Fatal(err)
		}
	}
	diff, err := Replay(filepath.Join(dir, "manifest.json"))
	if err != nil || len(diff) != 0 {
		t.Fatalf("replay: %v %v", err, diff)
	}
	if err := run.Write(dir, filepath.Dir(example)); err == nil {
		t.Fatal("a report directory must never be overwritten")
	}
}

func TestSameInputsSameHashes(t *testing.T) {
	a, err := Reconcile(example)
	if err != nil {
		t.Fatal(err)
	}
	b, err := Reconcile(example)
	if err != nil {
		t.Fatal(err)
	}
	if a.Manifest.ResultHash != b.Manifest.ResultHash || a.Manifest.Fingerprint != b.Manifest.Fingerprint {
		t.Fatal("two runs of the same config disagree")
	}
}

func TestReplayDetectsAChangedInput(t *testing.T) {
	run, err := Reconcile(example)
	if err != nil {
		t.Fatal(err)
	}
	report := filepath.Join(t.TempDir(), "report")
	if err := run.Write(report, filepath.Dir(example)); err != nil {
		t.Fatal(err)
	}
	// The report carries its own copies of the inputs: tamper with one of them.
	copies, err := filepath.Glob(filepath.Join(report, "inputs", "*"))
	if err != nil || len(copies) == 0 {
		t.Fatalf("inputs were not copied: %v", err)
	}
	if err := os.WriteFile(copies[0], []byte("tampered"), 0o644); err != nil {
		t.Fatal(err)
	}
	diff, err := Replay(filepath.Join(report, "manifest.json"))
	if err != nil || len(diff) != 1 || !strings.HasPrefix(diff[0], "input ") {
		t.Fatalf("a changed input must be reported: %v %v", err, diff)
	}
}

func TestPathsCannotLeaveTheirRoot(t *testing.T) {
	outer := t.TempDir()
	root := filepath.Join(outer, "work")
	if err := os.MkdirAll(root, 0o755); err != nil {
		t.Fatal(err)
	}
	secret := filepath.Join(outer, "secret.txt")
	if err := os.WriteFile(secret, []byte("do not read"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(secret, filepath.Join(root, "link.csv")); err != nil {
		t.Fatal(err)
	}
	for _, rel := range []string{"../secret.txt", "/etc/hosts", "link.csv", "a/../../secret.txt", ""} {
		if _, err := readInside(root, rel); err == nil {
			t.Errorf("%q was read", rel)
		}
	}
	if err := os.Mkdir(filepath.Join(root, "dir"), 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := readInside(root, "dir"); err == nil {
		t.Error("a directory was read as a file")
	}
}

func TestFormulaCellsAreInert(t *testing.T) {
	for in, want := range map[string]string{
		`=HYPERLINK("http://x")`: `'=HYPERLINK("http://x")`,
		"-2+3+cmd|' /C calc'!A0": "'-2+3+cmd|' /C calc'!A0",
		" =1+1":                  "' =1+1",
		"\n@SUM(A1)":             "'\n@SUM(A1)",
		"-72.82":                 "-72.82",
		"ORD-1001":               "ORD-1001",
	} {
		if got := inert(in); got != want {
			t.Errorf("inert(%q) = %q, want %q", in, got, want)
		}
	}
}
