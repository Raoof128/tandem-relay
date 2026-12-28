CREATE TABLE bridge (
  first_tree TEXT NOT NULL REFERENCES tree(id), second_tree TEXT NOT NULL REFERENCES tree(id),
  grant_id TEXT NOT NULL UNIQUE, CHECK(first_tree < second_tree), PRIMARY KEY(first_tree,second_tree)
) STRICT;

-- The short execution lifetime and the seven day retry mapping have different jobs.
CREATE TABLE handle (
  token TEXT PRIMARY KEY, sender TEXT NOT NULL REFERENCES mailbox(id),
  recipient TEXT NOT NULL REFERENCES mailbox(id), sender_gen INTEGER NOT NULL, recipient_gen INTEGER NOT NULL,
  sender_rev INTEGER NOT NULL, target_rev INTEGER NOT NULL, grant_id TEXT NOT NULL,
  offline INTEGER NOT NULL, directory_revision INTEGER, required_claim TEXT, issued INTEGER NOT NULL, used INTEGER
) STRICT;
CREATE INDEX by_sender ON handle(sender,issued);
CREATE TABLE event (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, box TEXT NOT NULL, task_rev INTEGER NOT NULL,
  message TEXT NOT NULL, parent TEXT, event TEXT NOT NULL, at_ms INTEGER NOT NULL
) STRICT;
CREATE INDEX event_stream ON event(box,task_rev,seq);
CREATE INDEX by_rate ON mail(sender,created);
CREATE INDEX replies ON mail(parent);
CREATE TABLE claim (
  tree TEXT NOT NULL, path TEXT NOT NULL, owner TEXT NOT NULL REFERENCES mailbox(id),
  expires INTEGER NOT NULL, PRIMARY KEY(tree,path)
) STRICT;
CREATE INDEX claim_owner ON claim(owner);
CREATE TABLE cursor (
  token TEXT PRIMARY KEY, box TEXT NOT NULL, generation INTEGER NOT NULL, task_rev INTEGER NOT NULL,
  policy INTEGER NOT NULL, kind TEXT NOT NULL, value TEXT NOT NULL, expires INTEGER NOT NULL
) STRICT;
CREATE INDEX by_expiry ON cursor(expires);
CREATE INDEX by_box ON cursor(box,kind);

-- A revoked grant or either participant's reassignment hides even metadata.
-- A new cross-checkout grant receives a fresh ID, so it cannot revive old mail.
CREATE VIEW eligible AS
SELECT m.* FROM mail m
JOIN mailbox s ON m.sender=s.id AND m.sender_rev=s.task_rev AND m.sender_tree=s.worktree
JOIN mailbox r ON m.recipient=r.id AND m.target_rev=r.task_rev AND m.recipient_tree=r.worktree
WHERE s.mode NOT IN ('revoked','hold','refused') AND r.mode NOT IN ('revoked','hold','refused')
AND ((s.worktree=r.worktree AND m.grant_id=s.worktree) OR EXISTS(
  SELECT 1 FROM bridge g WHERE g.first_tree=min(s.worktree,r.worktree)
    AND g.second_tree=max(s.worktree,r.worktree) AND g.grant_id=m.grant_id
));
