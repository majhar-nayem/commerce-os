// Package cli is the `cos` command (WF-17): reconciliation on a laptop, with no network and no
// database. It parses exports with the same profiles and parser as the ingestion service, runs the
// same engine as the recon service, writes CSV reports, and records a manifest from which `cos
// replay` reproduces the run and proves it produced the same hashes.
package cli

import (
	"bytes"
	"crypto/sha256"
	"encoding/csv"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/majhar-nayem/commerce-os/libs/go/money"
	"github.com/majhar-nayem/commerce-os/libs/go/recon"
	"github.com/majhar-nayem/commerce-os/libs/go/records/parse"
	"github.com/majhar-nayem/commerce-os/libs/go/records/profile"
	"github.com/majhar-nayem/commerce-os/libs/go/records/snapshot"
)

// Config is a reconciliation request (reconcile.json). Paths are relative to the config file.
type Config struct {
	Format   int         `json:"format"`
	Scope    string      `json:"scope"`
	AsOf     time.Time   `json:"as_of"`
	Rules    string      `json:"rules"`
	Ceiling  Ceiling     `json:"tolerance_ceiling"`
	Inputs   []InputSpec `json:"inputs"`
	BaseOpen string      `json:"base_open_items,omitempty"` // a previous report's open-items.ndjson
}

// Ceiling is the tenant's tolerance ceiling (INV-R-5): no rule may tolerate more.
type Ceiling struct {
	AbsMinor int64 `json:"abs_minor"`
	Bps      int   `json:"bps"`
}

func (c Ceiling) engine() recon.Ceiling { return recon.Ceiling{AbsMinor: c.AbsMinor, Bps: c.Bps} }

// InputSpec is one export: a CSV with the profile that reads it, or a snapshot exported by the
// ingestion service.
type InputSpec struct {
	Account  string `json:"account"`
	Profile  string `json:"profile,omitempty"`
	File     string `json:"file,omitempty"`
	Snapshot string `json:"snapshot,omitempty"`
}

// Manifest records everything a report depends on, with hashes, so the run can be replayed.
type Manifest struct {
	Format        int             `json:"format"`
	Tool          string          `json:"tool"`
	EngineVersion string          `json:"engine_version"`
	Config        Config          `json:"config"` // paths relative to the manifest's directory
	Files         []FileHash      `json:"files"`
	Fingerprint   string          `json:"fingerprint"`
	ResultHash    string          `json:"result_hash"`
	OpenItemsHash string          `json:"open_items_hash"`
	FindingsHash  string          `json:"findings_hash"`
	Counts        json.RawMessage `json:"counts"`
}

// FileHash pins one input file.
type FileHash struct {
	Path   string `json:"path"`
	SHA256 string `json:"sha256"`
}

// localKey keys the parser's hashes of raw content (customer references). The CLI's hashes stay
// on the machine that made them; they are not comparable with any tenant's.
var localKey = sha256.Sum256([]byte("commerceos cos local key v1"))

// Run is the result of reconciling a config.
type Run struct {
	Manifest Manifest
	Result   *recon.Result
	Hashes   recon.Hashes
	Errors   []RowError
	external map[string]string // record id -> the export's own id, for the reports
}

// RowError is a row a profile refused; refused rows never reach the engine.
type RowError struct {
	File string
	parse.RowError
}

// derived names: account and scope names map to stable UUIDs, record ids derive from the
// natural key, so the same files always give the same ids.
var space = uuid.MustParse("9b2f4a3c-6d1e-4f7a-8c5b-0e1d2c3b4a59")

func nameID(kind, name string) string { return uuid.NewSHA1(space, []byte(kind+"\x00"+name)).String() }

// Reconcile loads the config at path, runs the engine and returns the run with its manifest.
func Reconcile(path string) (*Run, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var cfg Config
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&cfg); err != nil {
		return nil, fmt.Errorf("config: %w", err)
	}
	return reconcile(cfg, filepath.Dir(path))
}

func reconcile(cfg Config, dir string) (*Run, error) {
	if cfg.Format != 1 || cfg.Scope == "" || cfg.AsOf.IsZero() || cfg.Rules == "" || len(cfg.Inputs) == 0 {
		return nil, errors.New("config: format 1 with scope, as_of, rules and inputs is required")
	}
	files := &fileSet{dir: dir}
	ruleBytes, err := files.read(cfg.Rules)
	if err != nil {
		return nil, err
	}
	rules, _, ruleHash, err := recon.ParseRuleSet(ruleBytes, cfg.Ceiling.engine())
	if err != nil {
		return nil, err
	}
	run := &Run{external: map[string]string{}}
	var records []recon.Record
	var snaps [][32]byte
	for _, in := range cfg.Inputs {
		lines, errs, err := files.input(in)
		if err != nil {
			return nil, err
		}
		run.Errors = append(run.Errors, errs...)
		// Each input is fingerprinted as the snapshot ingestion would have stored for it.
		var buf bytes.Buffer
		enc := json.NewEncoder(&buf)
		for _, l := range lines {
			if err := enc.Encode(l); err != nil {
				return nil, err
			}
			for _, r := range recon.FromSnapshot(l) {
				records = append(records, r)
				run.external[r.ID] = r.ExternalID
			}
		}
		snaps = append(snaps, sha256.Sum256(buf.Bytes()))
	}
	fp := recon.FingerprintInput{ScopeID: nameID("scope", cfg.Scope), ScopeVersion: 1, InputSnapshots: snaps,
		RuleSetHash: ruleHash, DirectiveSetHash: mustDirectiveHash(), AsOf: cfg.AsOf.UTC()}
	var base []recon.OpenItem
	if cfg.BaseOpen != "" {
		b, err := files.read(cfg.BaseOpen)
		if err != nil {
			return nil, err
		}
		if base, err = recon.ReadOpenItems(bytes.NewReader(b)); err != nil {
			return nil, err
		}
		fp.BaseOpenItems = sha256.Sum256(b)
	}
	fingerprint := recon.Fingerprint(fp)
	res, err := recon.Run(recon.Input{Fingerprint: fingerprint, AsOf: cfg.AsOf.UTC(), Rules: rules, Ceiling: cfg.Ceiling.engine(),
		Base: base, Records: records})
	if err != nil {
		return nil, err
	}
	if run.Hashes, err = res.Hash(); err != nil {
		return nil, err
	}
	run.Result = res
	counts, err := json.Marshal(map[string]int{"items": res.Counts.Items, "matched": res.Counts.Matched,
		"matched_with_variance": res.Counts.Variance, "proposed": res.Counts.Proposed, "unmatched": res.Counts.Unmatched,
		"duplicate": res.Counts.Duplicate, "excluded": res.Counts.Excluded, "findings": len(res.Findings),
		"refused_rows": len(run.Errors)})
	if err != nil {
		return nil, err
	}
	run.Manifest = Manifest{Format: 1, Tool: "cos", EngineVersion: recon.EngineVersion, Config: cfg, Files: files.hashes,
		Fingerprint: hex.EncodeToString(fingerprint[:]), ResultHash: hex.EncodeToString(run.Hashes.Result[:]),
		OpenItemsHash: hex.EncodeToString(run.Hashes.OpenItems[:]), FindingsHash: hex.EncodeToString(run.Hashes.Findings[:]),
		Counts: counts}
	return run, nil
}

func mustDirectiveHash() [32]byte {
	h, err := recon.DirectiveSetHash(nil)
	if err != nil {
		panic(err) // hashing an empty set cannot fail
	}
	return h
}

// fileSet reads input files relative to a directory and pins each one's hash.
type fileSet struct {
	dir    string
	hashes []FileHash
}

const maxFileBytes = 1 << 30

func (f *fileSet) read(rel string) ([]byte, error) {
	b, err := readInside(f.dir, rel)
	if err != nil {
		return nil, err
	}
	sum := sha256.Sum256(b)
	f.hashes = append(f.hashes, FileHash{Path: filepath.ToSlash(rel), SHA256: hex.EncodeToString(sum[:])})
	return b, nil
}

// readInside reads a regular file named by a path relative to root, and refuses anything that
// leaves root: "..", absolute paths, and symlinks that point outside. A config or manifest may come
// from someone else; it must not be able to make cos read ~/.ssh or a device.
func readInside(root, rel string) ([]byte, error) {
	clean := filepath.Clean(filepath.FromSlash(rel))
	if rel == "" || filepath.IsAbs(clean) || clean == ".." || strings.HasPrefix(clean, ".."+string(filepath.Separator)) {
		return nil, fmt.Errorf("%q: paths must stay inside %s", rel, root)
	}
	realRoot, err := filepath.EvalSymlinks(root)
	if err != nil {
		return nil, err
	}
	target, err := filepath.EvalSymlinks(filepath.Join(root, clean))
	if err != nil {
		return nil, err
	}
	if back, err := filepath.Rel(realRoot, target); err != nil || back == ".." ||
		strings.HasPrefix(back, ".."+string(filepath.Separator)) {
		return nil, fmt.Errorf("%q: resolves outside %s", rel, root)
	}
	// Stat before opening: opening a FIFO would block until someone writes to it.
	if st, err := os.Stat(target); err != nil {
		return nil, err
	} else if !st.Mode().IsRegular() {
		return nil, fmt.Errorf("%q is not a regular file", rel)
	}
	fh, err := os.Open(target)
	if err != nil {
		return nil, err
	}
	defer fh.Close()
	if st, err := fh.Stat(); err != nil {
		return nil, err
	} else if !st.Mode().IsRegular() {
		return nil, fmt.Errorf("%q is not a regular file", rel)
	}
	b, err := io.ReadAll(io.LimitReader(fh, maxFileBytes+1))
	if err == nil && len(b) > maxFileBytes {
		err = fmt.Errorf("%q is larger than %d bytes", rel, maxFileBytes)
	}
	return b, err
}

func (f *fileSet) input(in InputSpec) ([]snapshot.Line, []RowError, error) {
	if in.Account == "" || (in.Snapshot == "") == (in.File == "" || in.Profile == "") {
		return nil, nil, errors.New("config: each input names an account and either a file with its profile or a snapshot")
	}
	account := nameID("account", in.Account)
	if in.Snapshot != "" {
		b, err := f.read(in.Snapshot)
		if err != nil {
			return nil, nil, err
		}
		var lines []snapshot.Line
		err = snapshot.Read(bytes.NewReader(b), func(l snapshot.Line) error {
			// As in the service: an unchanged line repeats a record an earlier snapshot delivered.
			if l.Record != nil && l.Outcome != "unchanged" {
				lines = append(lines, l)
			}
			return nil
		})
		return lines, nil, err
	}
	pb, err := f.read(in.Profile)
	if err != nil {
		return nil, nil, err
	}
	def, err := profile.Parse(pb)
	if err != nil {
		return nil, nil, fmt.Errorf("%s: %w", in.Profile, err)
	}
	data, err := f.read(in.File)
	if err != nil {
		return nil, nil, err
	}
	var lines []snapshot.Line
	var errs []RowError
	_, err = parse.Read(bytes.NewReader(data), parse.Options{Profile: def, AccountID: account, HashKey: localKey[:]},
		func(r *parse.Record) error {
			lines = append(lines, snapshot.Line{V: snapshot.Version, Row: r.Row, AccountID: account,
				RecordID: nameID("record", account+"\x00"+string(r.Kind)+"\x00"+r.ExternalID),
				Revision: 1, Outcome: "created", ContentHash: hex.EncodeToString(r.ContentHash[:]), Record: r})
			return nil
		},
		func(e parse.RowError) error { errs = append(errs, RowError{File: in.File, RowError: e}); return nil })
	if err != nil {
		return nil, nil, fmt.Errorf("%s: %w", in.File, err)
	}
	return lines, errs, nil
}

// Write stores the reports and the manifest in dir, which must not exist yet or be empty. The
// report is self-contained: every input is copied into dir/inputs under its SHA-256, and the
// manifest names those copies, so the directory alone is the evidence and replays anywhere.
func (r *Run) Write(dir, configDir string) error {
	if entries, err := os.ReadDir(dir); err == nil && len(entries) > 0 {
		return fmt.Errorf("%s is not empty; reports are never overwritten", dir)
	}
	if err := os.MkdirAll(filepath.Join(dir, "inputs"), 0o755); err != nil {
		return err
	}
	m := r.Manifest
	moved := map[string]string{}
	copied := map[string]bool{}
	files := make([]FileHash, 0, len(m.Files))
	for _, f := range m.Files {
		b, err := readInside(configDir, f.Path)
		if err != nil {
			return err
		}
		if sum := sha256.Sum256(b); hex.EncodeToString(sum[:]) != f.SHA256 {
			return fmt.Errorf("%s changed while cos was running", f.Path)
		}
		copyPath := "inputs/" + f.SHA256
		if !copied[copyPath] { // two inputs with the same bytes share one copy
			if err := writeNew(filepath.Join(dir, filepath.FromSlash(copyPath)), b); err != nil {
				return err
			}
			files = append(files, FileHash{Path: copyPath, SHA256: f.SHA256})
			copied[copyPath] = true
		}
		moved[f.Path] = copyPath
	}
	remap := func(p string) (string, error) {
		if p == "" {
			return "", nil
		}
		if c, ok := moved[p]; ok {
			return c, nil
		}
		return "", fmt.Errorf("%s is used by the config but not pinned in the manifest", p)
	}
	cfg := m.Config
	var err error
	if cfg.Rules, err = remap(cfg.Rules); err != nil {
		return err
	}
	if cfg.BaseOpen, err = remap(cfg.BaseOpen); err != nil {
		return err
	}
	cfg.Inputs = append([]InputSpec(nil), cfg.Inputs...)
	for i := range cfg.Inputs {
		in := &cfg.Inputs[i]
		for _, p := range []*string{&in.Profile, &in.File, &in.Snapshot} {
			if *p, err = remap(*p); err != nil {
				return err
			}
		}
	}
	m.Config, m.Files = cfg, files

	res := r.Result
	writers := []struct {
		name  string
		write func(io.Writer) error
	}{
		{"manifest.json", func(w io.Writer) error { e := json.NewEncoder(w); e.SetIndent("", "  "); return e.Encode(m) }},
		{"result.json", func(w io.Writer) error { return json.NewEncoder(w).Encode(res) }},
		{"open-items.ndjson", func(w io.Writer) error { return recon.WriteOpenItems(w, res.OpenItems) }},
		{"items.csv", func(w io.Writer) error { return itemsCSV(w, res.Items, r.external) }},
		{"findings.csv", func(w io.Writer) error { return findingsCSV(w, res.Findings) }},
		{"payouts.csv", func(w io.Writer) error { return payoutsCSV(w, res.Decompositions, r.external) }},
		{"refused-rows.csv", func(w io.Writer) error { return refusedCSV(w, r.Errors) }},
	}
	for _, x := range writers {
		var buf bytes.Buffer
		if err := x.write(&buf); err != nil {
			return fmt.Errorf("%s: %w", x.name, err)
		}
		if err := writeNew(filepath.Join(dir, x.name), buf.Bytes()); err != nil {
			return err
		}
	}
	return nil
}

// writeNew creates a file that must not exist (O_EXCL also refuses to follow a planted symlink).
func writeNew(path string, b []byte) error {
	fh, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o644)
	if err != nil {
		return err
	}
	_, err = fh.Write(b)
	if cerr := fh.Close(); err == nil {
		err = cerr
	}
	return err
}

// amount formats minor units as a plain decimal in the currency's exponent: exact, no floats.
func amount(minor int64, currency string) string {
	return money.Amount{Minor: minor, Currency: money.Code(currency)}.String()
}

func writeCSV(w io.Writer, header []string, rows [][]string) error {
	cw := csv.NewWriter(w)
	if err := cw.Write(header); err != nil {
		return err
	}
	for _, r := range rows {
		for i, v := range r {
			r[i] = inert(v)
		}
		if err := cw.Write(r); err != nil {
			return err
		}
	}
	cw.Flush()
	return cw.Error()
}

var plainNumber = regexp.MustCompile(`^-?[0-9]+(\.[0-9]+)?$`)

// inert quotes a cell a spreadsheet would run as a formula (CSV injection): one starting, after
// any blanks, with = + - @ or a control character. Plain numbers such as "-72.82" stay numbers.
func inert(v string) string {
	t := strings.TrimLeft(v, " \t\r\n")
	if v == "" || plainNumber.MatchString(v) {
		return v
	}
	if t != v || t == "" || strings.ContainsRune("=+-@", rune(t[0])) || t[0] < 0x20 {
		return "'" + v
	}
	return v
}

func itemsCSV(w io.Writer, items []recon.Item, ext map[string]string) error {
	rows := make([][]string, 0, len(items))
	for _, it := range items {
		rows = append(rows, []string{ext[it.RecordID], it.RecordID, it.Kind, it.AccountID, it.Outcome, amount(it.Amount, it.Currency),
			it.Currency, amount(it.Variance, it.Currency), strconv.Itoa(it.AgeDays), it.RuleKey, it.GroupID})
	}
	return writeCSV(w, []string{"external_id", "record_id", "kind", "account_id", "outcome", "amount", "currency", "variance",
		"age_days", "rule", "group_id"}, rows)
}

func findingsCSV(w io.Writer, fs []recon.Finding) error {
	rows := make([][]string, 0, len(fs))
	for _, f := range fs {
		rows = append(rows, []string{f.Kind, f.RecordKind, f.ExternalID, amount(f.Amount, f.Currency), f.Currency,
			strconv.Itoa(f.AgeDays), f.Reason, f.RecordID, f.Fingerprint})
	}
	return writeCSV(w, []string{"kind", "record_kind", "external_id", "amount", "currency", "age_days", "reason",
		"record_id", "fingerprint"}, rows)
}

func payoutsCSV(w io.Writer, ds []recon.Decomposition, ext map[string]string) error {
	var rows [][]string
	for _, d := range ds {
		for _, c := range d.Components {
			rows = append(rows, []string{ext[d.PayoutID], d.Status, amount(d.Amount, d.Currency), d.Currency, c.Name,
				amount(c.Amount, d.Currency), strconv.Itoa(c.Count), amount(d.Residual, d.Currency)})
		}
		if len(d.Components) == 0 {
			rows = append(rows, []string{ext[d.PayoutID], d.Status, amount(d.Amount, d.Currency), d.Currency, "", "", "0",
				amount(d.Residual, d.Currency)})
		}
	}
	return writeCSV(w, []string{"payout", "status", "payout_amount", "currency", "component", "component_amount",
		"records", "residual"}, rows)
}

func refusedCSV(w io.Writer, errs []RowError) error {
	rows := make([][]string, 0, len(errs))
	for _, e := range errs {
		rows = append(rows, []string{e.File, strconv.Itoa(e.Row), e.ReasonCode, e.Column})
	}
	return writeCSV(w, []string{"file", "row", "reason", "column"}, rows)
}

// Replay re-runs a report from its manifest: it checks every pinned file, recomputes the result
// and compares the hashes. It returns the hashes that differ (none means reproduced).
func Replay(manifestPath string) ([]string, error) {
	raw, err := os.ReadFile(manifestPath)
	if err != nil {
		return nil, err
	}
	var m Manifest
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&m); err != nil {
		return nil, fmt.Errorf("manifest: %w", err)
	}
	if m.Format != 1 {
		return nil, fmt.Errorf("manifest format %d is not supported", m.Format)
	}
	if m.EngineVersion != recon.EngineVersion {
		return nil, fmt.Errorf("the report was made by engine %s; this is engine %s", m.EngineVersion, recon.EngineVersion)
	}
	dir := filepath.Dir(manifestPath)
	for _, f := range m.Files {
		b, err := readInside(dir, f.Path)
		if err != nil {
			return nil, err
		}
		if sum := sha256.Sum256(b); hex.EncodeToString(sum[:]) != f.SHA256 {
			return []string{"input " + f.Path}, nil
		}
	}
	run, err := reconcile(m.Config, dir)
	if err != nil {
		return nil, err
	}
	var diff []string
	for _, c := range []struct{ name, want, got string }{
		{"fingerprint", m.Fingerprint, run.Manifest.Fingerprint},
		{"result_hash", m.ResultHash, run.Manifest.ResultHash},
		{"open_items_hash", m.OpenItemsHash, run.Manifest.OpenItemsHash},
		{"findings_hash", m.FindingsHash, run.Manifest.FindingsHash},
	} {
		if c.want != c.got {
			diff = append(diff, c.name)
		}
	}
	return diff, nil
}
