# Use bash syntax, mitigates dash's printf on Debian.
# Not `SHELL:=/usr/bin/env bash`: GNU make < 4.4 splits that on the space and fails 127.
SHELL := $(shell command -v bash 2>/dev/null || echo /bin/bash)
export TOP:=$(shell dirname "$(abspath $(lastword $(MAKEFILE_LIST)))")
name:=$(shell node -p 'JSON.parse(require("fs").readFileSync("$(TOP)/package.json","utf8")).name' 2>/dev/null)
VERSION ?= $$(node -p 'require("./package.json").version' 2>/dev/null)
# The pi installation `make link` points node_modules at.
PI_HOME ?= $(HOME)/.pi/agent/install
PI_VER ?= $$(cat "$(PI_HOME)/current-version" 2>/dev/null)
# The pi packages the extension imports. Add one here when the source imports it,
# so a missing peerDependency fails at `make link` instead of at runtime.
PI_PKGS := pi-coding-agent pi-ai
# Releases go to `latest`; the `next` pilot tag was retired (nothing installed by
# it, and `latest` had tracked the 0.1.x line all along). Pass TAG=next to revive it.
TAG ?= latest
# The version a release target bumps to.
V ?=
# The branch the release commit lands on: the current one.
BRANCH ?= $(shell git symbolic-ref --short HEAD 2>/dev/null || echo master)

.DEFAULT_GOAL := help

.PHONY: help
help:
	@echo
	@echo "▍Help"
	@echo "▀▀▀▀▀▀"
	@echo
	@echo "Available targets:"
	@echo "    setup:              npm install the dev dependencies"
	@echo "    link:               point node_modules at the installed pi instead (optional: PI_VER=X.Y.Z);"
	@echo "                        a later npm install prunes these links, so run link last"
	@echo
	@echo "    dev:                run pi on this extension from the working tree"
	@echo "    test:               run the tests"
	@echo "    typecheck:          tsc --noEmit over the extension sources"
	@echo "    check-pi:           compare the pi in node_modules with the installed one"
	@echo "    check:              check-pi + typecheck + test"
	@echo "    preflight:          cross-repo release checks (pi version, sync, docs links)"
	@echo "    sync-pi:            rewrite the tested-pi spans to the installed version"
	@echo "    e2e:                opt-in end-to-end test (real pi + mock_llm, needs a sibling checkout)"
	@echo "    models:             list the models pi knows (cached or primed, not live)"
	@echo
	@echo "    graph:              refresh the trail graph (.trail/cache/) after big code changes"
	@echo
	@echo "    pack:               show what the npm tarball would ship (dry run)"
	@echo "    publish:            check + pack, then publish to npm (TAG=$(TAG); refuses a file: dependency)"
	@echo "    release:            check, bump, commit and tag a release (required: V=X.Y.Z)"
	@echo
	@echo "    clean:              clean the build tree"
	@echo "    distclean (dc):     clean everything (even node_modules)"
	@echo
	@printf "Makefile debug info:\n\t- name=%q\n\t- VERSION=%q\n\t- node=%q\n\t- pi=%q\n\t- PI_VER=%q\n\n" \
		"$(name)" "$(VERSION)" "$$(node --version 2>/dev/null)" "$$(pi --version 2>/dev/null)" "$(PI_VER)"


.PHONY: setup
setup:
	# --legacy-peer-deps keeps npm from fetching the "*" pi peer; `make link` provides it.
	npm install --ignore-scripts --legacy-peer-deps


.PHONY: link
link:
	@[ -f package.json ] || { echo "Error: package.json is missing."; exit 1; }
	@[ -n "$(PI_VER)" ] || { echo "Error: no pi version in $(PI_HOME)/current-version; set PI_VER=X.Y.Z"; exit 1; }
	@[ -d "$(PI_HOME)/releases/$(PI_VER)/node_modules/@earendil-works" ] || \
		{ echo "Error: pi $(PI_VER) is not installed in $(PI_HOME)/releases/"; exit 1; }
	@for pkg in $(PI_PKGS); do \
		[ -f "$(PI_HOME)/releases/$(PI_VER)/node_modules/@earendil-works/$$pkg/package.json" ] || \
			{ echo "Error: pi $(PI_VER) has no $$pkg in $(PI_HOME)/releases/"; exit 1; }; \
	done
	mkdir -p node_modules/@earendil-works
	# npm may have put a real copy there; rm does not follow links.
	for pkg in $(PI_PKGS); do \
		dest="node_modules/@earendil-works/$$pkg"; \
		rm -rf "$$dest" && \
			ln -s "$(PI_HOME)/releases/$(PI_VER)/node_modules/@earendil-works/$$pkg" "$$dest" || exit 1; \
	done


# npm installs a pi of its own that no update of pi touches, so the tests could pass
# on a pi that nobody runs any more. PI_VER=X.Y.Z tests against another version.
.PHONY: check-pi
check-pi:
	@want="$(PI_VER)"; \
	if [ -z "$$want" ]; then \
		echo "Note: no installed pi in $(PI_HOME), so the pi in node_modules is not checked."; exit 0; \
	fi; \
	[ -d "$(PI_HOME)/releases/$$want/node_modules/@earendil-works" ] || \
		{ echo "Error: pi $$want is not installed in $(PI_HOME)/releases/"; exit 1; }; \
	for pkg in $(PI_PKGS); do \
		have="$$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).version' \
			"node_modules/@earendil-works/$$pkg/package.json" 2>/dev/null)"; \
		[ "$$have" = "$$want" ] && continue; \
		if [ -n "$$have" ]; then found="$$pkg $$have"; else found="no $$pkg"; fi; \
		echo "Error: node_modules has $$found, the installed pi is $$want; run 'make link'."; exit 1; \
	done


.PHONY: dev
dev:
	@[ -f src/extension.ts ] || { echo "Error: src/extension.ts does not exist yet."; exit 1; }
	pi -e ./src/extension.ts


.PHONY: test
test:
	npm test


.PHONY: typecheck
typecheck:
	npm run typecheck


# The shared preflight tool lives in the sibling kit checkout.
KIT_DIR ?= $(TOP)/../pi-provider-kit

.PHONY: preflight
preflight:
	@[ -f "$(KIT_DIR)/tools/preflight.mjs" ] || { echo "Error: no $(KIT_DIR)/tools/preflight.mjs"; exit 1; }
	node "$(KIT_DIR)/tools/preflight.mjs"


.PHONY: sync-pi
sync-pi:
	@[ -f "$(KIT_DIR)/tools/preflight.mjs" ] || { echo "Error: no $(KIT_DIR)/tools/preflight.mjs"; exit 1; }
	node "$(KIT_DIR)/tools/preflight.mjs" --sync-pi


.PHONY: check
check: check-pi typecheck test


# Opt-in end-to-end test against a sibling mock_llm checkout (real pi + real HTTP).
MOCK_LLM_DIR ?= $(TOP)/../mock_llm
MOCK_LLM_PYTHON ?= $(MOCK_LLM_DIR)/.venv/bin/python

.PHONY: e2e
e2e:
	@[ -x "$(MOCK_LLM_PYTHON)" ] || \
		{ echo "Error: no mock_llm python at $(MOCK_LLM_PYTHON); set MOCK_LLM_DIR"; exit 1; }
	MOCK_LLM_DIR="$(MOCK_LLM_DIR)" MOCK_LLM_PYTHON="$(MOCK_LLM_PYTHON)" node --test tests/e2e.test.ts


.PHONY: models
models:
	@echo "Cached or factory-primed only (run /local in pi for live data):"
	pi --list-models


.PHONY: graph
graph:
	trail build


.PHONY: pack
pack: check
	npm pack --dry-run


# pi-provider-kit is a published version range (built to JS + .d.ts: plain Node
# cannot type-strip a package inside node_modules). tools/check-publish-deps.mjs
# refuses a `file:` spec, which npm would publish verbatim.
.PHONY: guard-publish
guard-publish:
	node tools/check-publish-deps.mjs


.PHONY: publish
publish: guard-publish pack
	@npm whoami >/dev/null 2>&1 || { echo "Error: not logged in to npm."; exit 1; }
	npm publish --tag "$(TAG)"


.PHONY: release
release: check
	@[ -n "$(V)" ] || { echo "Error: V is not set.  Usage: make V=X.Y.Z release"; exit 1; }
	@[[ "$(V)" =~ ^[0-9]+\.[0-9]+\.[0-9]+$$ ]] || { echo "Error: V must be X.Y.Z (got $(V))."; exit 1; }
	@if [ "$$(printf '%s\n%s\n' "$(VERSION)" "$(V)" | sort -V | tail -1)" != "$(V)" ] || [ "$(V)" = "$(VERSION)" ]; then \
		echo "Error: V ($(V)) must be greater than the current $(VERSION)."; exit 1; fi
	@[ -z "$$(git status --porcelain)" ] || { echo "Error: the working tree is dirty; commit or stash first."; exit 1; }
	@! git rev-parse -q --verify "refs/tags/v$(V)" >/dev/null || { echo "Error: tag v$(V) exists."; exit 1; }
	# --no-git-tag-version: npm version would commit and tag on its own, and the
	# following git commit/tag would then fail.
	npm version "$(V)" --no-git-tag-version
	git add -A
	git commit -m "release v$(V)"
	git tag -a "v$(V)" -m "release v$(V)"
	@echo "Tagged v$(V) on $(BRANCH). Push when a remote exists."


.PHONY: clean
clean:
	rm -f *.tgz *.tsbuildinfo
	rm -rf dist coverage


.PHONY: distclean
distclean: clean
	# node_modules may hold real packages (setup) or only links (link); rm does not follow links.
	rm -rf node_modules


.PHONY: dc
dc: distclean
