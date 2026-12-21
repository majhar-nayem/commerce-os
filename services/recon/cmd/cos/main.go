// Command cos reconciles exports on a laptop (WF-17): no network, no database, the same parser and
// engine as the services.
//
//	cos reconcile <reconcile.json> --out <report-dir>
//	cos replay <report-dir>/manifest.json
package main

import (
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/majhar-nayem/commerce-os/services/recon/internal/cli"
)

const usage = `cos reconciles exports offline with the CommerceOS engine.

  cos reconcile <reconcile.json> --out <dir>   run, write CSV reports and a manifest
  cos replay <dir>/manifest.json               re-run from the manifest and compare hashes

Exit status: 0 success (replay: reproduced), 1 replay differs, 2 usage or input error.
`

func main() { os.Exit(run(os.Args[1:], os.Stdout, os.Stderr)) }

func run(args []string, stdout, stderr io.Writer) int {
	if len(args) == 0 {
		fmt.Fprint(stderr, usage)
		return 2
	}
	switch args[0] {
	case "reconcile":
		fs := flag.NewFlagSet("reconcile", flag.ContinueOnError)
		fs.SetOutput(stderr)
		out := fs.String("out", "", "report directory (must not exist or be empty)")
		if err := fs.Parse(reorder(args[1:])); err != nil {
			return 2
		}
		if fs.NArg() != 1 || *out == "" {
			fmt.Fprint(stderr, usage)
			return 2
		}
		r, err := cli.Reconcile(fs.Arg(0))
		if err == nil {
			err = r.Write(*out, filepath.Dir(fs.Arg(0)))
		}
		if err != nil {
			fmt.Fprintln(stderr, "cos:", err)
			return 2
		}
		fmt.Fprintf(stdout, "reconciled: %s\nresult_hash %s\nreports in %s\n", r.Manifest.Counts, r.Manifest.ResultHash, *out)
		return 0
	case "replay":
		if len(args) != 2 {
			fmt.Fprint(stderr, usage)
			return 2
		}
		diff, err := cli.Replay(args[1])
		if err != nil {
			fmt.Fprintln(stderr, "cos:", err)
			return 2
		}
		if len(diff) > 0 {
			fmt.Fprintln(stdout, "NOT reproduced; differs in:", strings.Join(diff, ", "))
			return 1
		}
		fmt.Fprintln(stdout, "reproduced: every hash matches the manifest")
		return 0
	case "-h", "--help", "help":
		fmt.Fprint(stdout, usage)
		return 0
	}
	fmt.Fprint(stderr, usage)
	return 2
}

// reorder puts flags before positional arguments, so `cos reconcile cfg.json --out dir` works.
func reorder(args []string) []string {
	var flags, pos []string
	for i := 0; i < len(args); i++ {
		a := args[i]
		if strings.HasPrefix(a, "-") {
			flags = append(flags, a)
			if !strings.Contains(a, "=") && i+1 < len(args) {
				flags = append(flags, args[i+1])
				i++
			}
			continue
		}
		pos = append(pos, a)
	}
	return append(flags, pos...)
}
