.PHONY: dev dev-voice test-voice migrate-local comments test test-py test-worker deploy

PORT ?= 8791
COMMENTS = uv run scripts/comments.py --config example/wrangler.jsonc

migrate-local:   ## create/upgrade the local D1 that `make dev` uses
	cd example && wrangler d1 migrations apply feedback-comments --local

dev: migrate-local   ## the example on http://localhost:$(PORT) with a local D1
	cd example && wrangler dev --ip 127.0.0.1 --port $(PORT)

dev-voice: migrate-local   ## the same, with voice notes playable on the page
	cd example && wrangler dev --ip 127.0.0.1 --port $(PORT) --var VOICE_PUBLIC:1

test-voice:      ## record and play in Chromium with a fake microphone; needs `make dev-voice` running
	uv run tools/check_voice.py http://127.0.0.1:$(PORT)/

comments:        ## open notes in the local database (ALL=1 for every note)
	$(COMMENTS) --local $(if $(ALL),--all)

test: test-py test-worker   ## everything CI runs

test-py:         ## comments.py, the catalog/whitelist check, the panel in a headless Chrome
	uv run --with pytest pytest -q tests

test-worker:     ## the server, against a fake D1 and a real SQLite
	node --test tests/worker.test.mjs tests/voice.test.mjs

deploy:          ## yours: placeholders in example/wrangler.jsonc filled in first
	cd example && wrangler d1 migrations apply feedback-comments --remote
	cd example && wrangler deploy
