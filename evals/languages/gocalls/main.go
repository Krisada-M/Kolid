// Command gocalls prints where every call in a module leads, as go/types sees it.
//
// Packages outside the module, other than the standard library, are left empty: calls on their
// types stay unresolved, which is fine because only calls into the module are scored.
package main

import (
	"bufio"
	"encoding/json"
	"go/ast"
	"go/build"
	"go/importer"
	"go/parser"
	"go/token"
	"go/types"
	"os"
	"path/filepath"
	"strings"
)

type call struct {
	File string `json:"file"`
	Line int    `json:"line"`
	Col  int    `json:"col"`
	Name string `json:"name"`
	To   string `json:"to"`
	At   int    `json:"at"`
	Self bool   `json:"self"`
}

type loader struct {
	root, module string
	fset         *token.FileSet
	std          types.Importer
	done         map[string]*types.Package
	out          *json.Encoder
}

func (l *loader) Import(path string) (*types.Package, error) {
	if p, ok := l.done[path]; ok {
		return p, nil
	}
	if path == l.module || strings.HasPrefix(path, l.module+"/") {
		return l.check(path), nil
	}
	if first := strings.Split(path, "/")[0]; !strings.Contains(first, ".") {
		if p, err := l.std.Import(path); err == nil {
			l.done[path] = p
			return p, nil
		}
	}
	p := types.NewPackage(path, path[strings.LastIndex(path, "/")+1:])
	p.MarkComplete()
	l.done[path] = p
	return p, nil
}

func (l *loader) check(path string) *types.Package {
	dir := filepath.Join(l.root, strings.TrimPrefix(strings.TrimPrefix(path, l.module), "/"))
	info, err := build.Default.ImportDir(dir, 0)
	if err != nil {
		p := types.NewPackage(path, "none")
		l.done[path] = p
		return p
	}
	var files []*ast.File
	for _, name := range info.GoFiles {
		if f, err := parser.ParseFile(l.fset, filepath.Join(dir, name), nil, parser.SkipObjectResolution); err == nil {
			files = append(files, f)
		}
	}
	uses := &types.Info{Uses: map[*ast.Ident]types.Object{}}
	conf := types.Config{Importer: l, Error: func(error) {}, FakeImportC: true}
	p, _ := conf.Check(path, l.fset, files, uses)
	l.done[path] = p
	for _, f := range files {
		for _, d := range f.Decls {
			ast.Inspect(d, func(n ast.Node) bool {
				c, ok := n.(*ast.CallExpr)
				if !ok {
					return true
				}
				id := called(c.Fun)
				if id == nil {
					return true
				}
				fn, ok := uses.Uses[id].(*types.Func)
				if !ok {
					return true
				}
				to := l.fset.Position(fn.Origin().Pos())
				rel, err := filepath.Rel(l.root, to.Filename)
				if err != nil || strings.HasPrefix(rel, "..") {
					return true
				}
				at := l.fset.Position(id.Pos())
				from, _ := filepath.Rel(l.root, at.Filename)
				l.out.Encode(call{from, at.Line, at.Column, id.Name, rel, to.Line, fn.Pos() >= d.Pos() && fn.Pos() <= d.End()})
				return true
			})
		}
	}
	return p
}

func called(e ast.Expr) *ast.Ident {
	switch e := e.(type) {
	case *ast.Ident:
		return e
	case *ast.SelectorExpr:
		return e.Sel
	case *ast.ParenExpr:
		return called(e.X)
	case *ast.IndexExpr:
		return called(e.X)
	case *ast.IndexListExpr:
		return called(e.X)
	}
	return nil
}

func main() {
	root, _ := filepath.Abs(os.Args[1])
	text, err := os.ReadFile(filepath.Join(root, "go.mod"))
	if err != nil {
		panic(err)
	}
	w := bufio.NewWriter(os.Stdout)
	defer w.Flush()
	l := &loader{root: root, fset: token.NewFileSet(), done: map[string]*types.Package{}, out: json.NewEncoder(w)}
	for _, line := range strings.Split(string(text), "\n") {
		if f := strings.Fields(line); len(f) == 2 && f[0] == "module" {
			l.module = strings.Trim(f[1], `"`)
		}
	}
	l.std = importer.ForCompiler(l.fset, "source", nil)
	filepath.WalkDir(root, func(p string, d os.DirEntry, err error) error {
		if err != nil || !d.IsDir() {
			return nil
		}
		if n := d.Name(); p != root && (strings.HasPrefix(n, ".") || strings.HasPrefix(n, "_") || n == "testdata" || n == "vendor") {
			return filepath.SkipDir
		}
		if _, err := os.Stat(filepath.Join(p, "go.mod")); err == nil && p != root {
			return filepath.SkipDir
		}
		rel, _ := filepath.Rel(root, p)
		path := l.module
		if rel != "." {
			path += "/" + filepath.ToSlash(rel)
		}
		l.Import(path)
		return nil
	})
}
