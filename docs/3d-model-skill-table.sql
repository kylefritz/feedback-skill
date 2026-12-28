-- For a `comments` table made by 3d-model-skill (model, show, cam), so this repo's Worker can use it.
-- Adds columns and fills them from the old ones, which stay as they are. Those don't allow an empty
-- value, so the Worker goes on writing them (docs/adopting.md, "Another table").
ALTER TABLE comments ADD COLUMN page TEXT;
ALTER TABLE comments ADD COLUMN view TEXT;
ALTER TABLE comments ADD COLUMN viewport TEXT;
UPDATE comments SET page = model, view = cam;
CREATE INDEX comments_page ON comments (page, created);
