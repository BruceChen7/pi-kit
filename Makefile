.PHONY: help install install-all install-plugins install-skills install-third-party \
	install-clis install-opencli-adapters update-clis update-peer-deps update-skills test lint \
	package-settings restore-settings \
	doop-start doop-stop doop-update

PLUGIN_SCOPE ?= --library
THIRD_PARTY_MODE ?= --install-only
SKILLS_COMMAND ?= import
DOOP_DIR ?= doop-docker

help:
	@echo "pi-kit installer targets:"
	@echo "  make install                 Install all: plugins, skills, third-party, extension CLIs, opencli adapters, peer deps"
	@echo "  make install-plugins         Install repo plugins (PLUGIN_SCOPE=--library|--project|--autoload)"
	@echo "  make install-skills          Install prompts and skills; uninstall skills removed from skills.txt"
	@echo "                              (SKILLS_COMMAND=import|update|export)"
	@echo "  make install-third-party     Install third-party plugins (THIRD_PARTY_MODE=--install-only|--enable-defaults)"
	@echo "  make install-clis            Install external CLIs required by extensions/ (codex, qmd, plannotator, gh, ...)"
	@echo "  make update-clis             Upgrade those CLIs to the latest release (npm @latest, plannotator latest, brew/apt upgrade)"
	@echo "  make install-opencli-adapters Install opencli adapters under opencli/clis/"
	@echo "  make update-peer-deps        Sync pi peerDependencies to local pi --version"
	@echo "  make package-settings       Package extension settings + plugin data + ~/.config/qmd/index.yml + ~/work/*/.pi/teach learn data into a zip with manifest + restore guide (repo root)"
	@echo "  make restore-settings       Restore extension settings + plugin data + qmd config + teach data from a package-settings zip"
	@echo "                              (ZIP=<zip-or-dir> | DRY_RUN=1 preview | NO_BACKUP=1 skip .bak backups)"
	@echo ""
	@echo "  make doop-start              Start local doop container (host :4300; first run builds)"
	@echo "  make doop-stop               Stop local doop container (bind-mounted data stays)"
	@echo "  make doop-update             Rebuild doop (DOOP_REF=tag|sha, default v0.15.0)"
	@echo ""
	@echo "Examples:"
	@echo "  make install"
	@echo "  make install-plugins PLUGIN_SCOPE=--project"
	@echo "  make install-third-party THIRD_PARTY_MODE=--enable-defaults"
	@echo "  make doop-start"

install: install-all

install-all: install-plugins install-skills install-third-party install-clis install-opencli-adapters update-peer-deps

install-plugins:
	./install-plugins.sh $(PLUGIN_SCOPE)

install-skills:
	./skills/migrate.sh $(SKILLS_COMMAND)

install-third-party:
	./install-third-party-plugins.sh $(THIRD_PARTY_MODE)

install-clis:
	./install-extension-clis.sh

update-clis:
	./install-extension-clis.sh --update

install-opencli-adapters:
	./install-opencli-adapters.sh

update-peer-deps:
	npm run update:pi-agent

package-settings:
	node scripts/package-settings.mjs

restore-settings:
	node scripts/restore-settings.mjs

update-skills:
	./skills/migrate.sh update

test:
	npm test

lint:
	npm run lint

doop-start:
	$(MAKE) -C $(DOOP_DIR) start

doop-stop:
	$(MAKE) -C $(DOOP_DIR) stop

doop-update:
	$(MAKE) -C $(DOOP_DIR) update
