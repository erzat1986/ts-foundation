CREATE TABLE foundation.tree_version (singleton boolean PRIMARY KEY CHECK (singleton), version integer NOT NULL CHECK (version>0));
INSERT INTO foundation.tree_version(singleton,version) VALUES(true,1);
