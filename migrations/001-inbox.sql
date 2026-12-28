-- Only applied to a newly provisioned, empty file. No inferred legacy identities.
CREATE TABLE settings (
  id INTEGER PRIMARY KEY CHECK(id=1), paused INTEGER NOT NULL DEFAULT 0,
  revision INTEGER NOT NULL DEFAULT 1, policy INTEGER NOT NULL DEFAULT 1
) STRICT;
INSERT INTO settings(id) VALUES(1);

CREATE TABLE project (
  id TEXT PRIMARY KEY, repository TEXT NOT NULL, codex TEXT NOT NULL, claude TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1, policy INTEGER NOT NULL DEFAULT 1,
  UNIQUE(repository,codex,claude)
) STRICT;
CREATE TABLE tree (
  id TEXT PRIMARY KEY, scope TEXT NOT NULL REFERENCES project(id),
  checkout TEXT NOT NULL, evidence TEXT NOT NULL, UNIQUE(scope,checkout), UNIQUE(scope,id)
) STRICT;
CREATE TABLE mailbox (
  id TEXT PRIMARY KEY, scope TEXT NOT NULL, worktree TEXT NOT NULL,
  provider TEXT NOT NULL CHECK(provider IN ('codex','claude')),
  profile TEXT NOT NULL, native_id TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK(generation>0), task_rev INTEGER NOT NULL DEFAULT 1,
  task TEXT NOT NULL DEFAULT '', area TEXT NOT NULL DEFAULT '', paths TEXT NOT NULL DEFAULT '[]',
  activity TEXT NOT NULL DEFAULT 'idle', mode TEXT NOT NULL
    CHECK(mode IN ('online','joining','quiet','offline','hold','revoked','refused')),
  lease INTEGER NOT NULL, verified INTEGER NOT NULL,
  UNIQUE(scope,provider,profile,native_id), UNIQUE(scope,id),
  FOREIGN KEY(scope,worktree) REFERENCES tree(scope,id)
) STRICT;

-- Adapted receipt constraints from the supplied v2 example.
CREATE TABLE mail (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  scope TEXT NOT NULL,
  sender TEXT NOT NULL,
  recipient TEXT NOT NULL,
  sender_tree TEXT NOT NULL,
  recipient_tree TEXT NOT NULL,
  grant_id TEXT NOT NULL,
  offline INTEGER NOT NULL,
  stored_event INTEGER NOT NULL DEFAULT 0,
  abandoned INTEGER,
  sender_gen INTEGER NOT NULL,
  recipient_gen INTEGER NOT NULL,
  sender_rev INTEGER NOT NULL CHECK(sender_rev>0),
  target_rev INTEGER NOT NULL CHECK(target_rev>0),
  idem TEXT NOT NULL,
  digest TEXT,                -- canonical request fingerprint
  parent TEXT REFERENCES mail(id),
  conversation TEXT NOT NULL,          -- root message id
  kind TEXT NOT NULL CHECK(kind IN ('question','update','change','conflict','reply')),
  body TEXT,
  redacted_at INTEGER,
  created INTEGER NOT NULL,
  expires INTEGER NOT NULL CHECK(expires > created),
  fetched INTEGER,
  decision TEXT CHECK(decision IN ('seen','accepted','declined','deferred')),
  decided INTEGER,
  outcome TEXT CHECK(outcome IN ('done','failed','cancelled')),
  finished INTEGER,
  UNIQUE(sender,idem),
  CHECK(sender <> recipient),
  CHECK((body IS NULL AND redacted_at IS NOT NULL AND redacted_at>=created)
     OR (body IS NOT NULL AND redacted_at IS NULL AND length(CAST(body AS BLOB)) BETWEEN 1 AND 8192
         AND length(trim(body))>0 AND instr(body,char(0))=0)),
  CHECK((parent IS NULL AND kind <> 'reply' AND conversation = id)
     OR (parent IS NOT NULL AND kind = 'reply')),
  CHECK(fetched IS NULL OR (fetched >= created AND fetched < expires)),
  CHECK((decision IS NULL) = (decided IS NULL)),
  CHECK(decision IS NULL OR (fetched IS NOT NULL AND decided >= fetched AND decided < expires)),
  CHECK((outcome IS NULL) = (finished IS NULL)),
  CHECK(outcome IS NULL OR (decision IS 'accepted' AND finished >= decided)),
  FOREIGN KEY(scope,sender) REFERENCES mailbox(scope,id),
  FOREIGN KEY(scope,recipient) REFERENCES mailbox(scope,id)
) STRICT;
CREATE INDEX receiving ON mail(recipient,seq) WHERE decision IS NULL;
CREATE INDEX pending_expiry ON mail(expires);
CREATE INDEX by_conversation ON mail(conversation,seq);

-- Reject redirection or a forged reply chain even if broker validation regresses.
CREATE TRIGGER valid_reply BEFORE INSERT ON mail
WHEN NEW.parent IS NOT NULL AND NOT EXISTS (
   SELECT 1 FROM mail p WHERE p.id=NEW.parent AND p.scope=NEW.scope
    AND p.recipient=NEW.sender AND p.sender=NEW.recipient
    AND p.sender_tree=NEW.recipient_tree AND p.recipient_tree=NEW.sender_tree
    AND p.grant_id=NEW.grant_id AND p.abandoned IS NULL
    AND p.conversation=NEW.conversation AND p.fetched IS NOT NULL
    AND NEW.sender_rev=p.target_rev AND NEW.target_rev=p.sender_rev
    AND (p.expires>NEW.created OR (p.decision='accepted' AND p.outcome IS NULL))
)
BEGIN SELECT RAISE(ABORT,'invalid reply'); END;

CREATE TRIGGER fixed_route BEFORE UPDATE OF id,scope,sender,recipient,sender_rev,
    target_rev,sender_tree,recipient_tree,grant_id,offline,sender_gen,recipient_gen,idem,parent,conversation,kind,created,expires ON mail
BEGIN SELECT RAISE(ABORT,'immutable routing fields'); END;
CREATE TRIGGER fixed_decision BEFORE UPDATE OF decision,decided ON mail
WHEN OLD.decision IS NOT NULL AND (OLD.decision <> 'deferred' OR NEW.decision IS NULL)
BEGIN SELECT RAISE(ABORT,'decision already recorded'); END;
CREATE TRIGGER fixed_outcome BEFORE UPDATE OF outcome,finished ON mail
WHEN OLD.outcome IS NOT NULL
BEGIN SELECT RAISE(ABORT,'outcome already recorded'); END;
CREATE TRIGGER no_digest_restore BEFORE UPDATE OF digest ON mail
WHEN OLD.digest IS NULL OR NEW.digest IS NOT NULL
BEGIN SELECT RAISE(ABORT,'redaction only'); END;
CREATE TRIGGER no_body_restore BEFORE UPDATE OF body,redacted_at ON mail
WHEN OLD.body IS NULL OR NEW.body IS NOT NULL
BEGIN SELECT RAISE(ABORT,'redaction only'); END;

CREATE TABLE audit (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  at_ms INTEGER NOT NULL,
  box TEXT NOT NULL,
  mail_id TEXT,
  event TEXT NOT NULL,
  reason_code TEXT
) STRICT;
