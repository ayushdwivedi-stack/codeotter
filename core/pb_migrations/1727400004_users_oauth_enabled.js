// Enables OAuth sign-in on users.
migrate(
  (app) => {
    const c = app.findCollectionByNameOrId("users");
    c.oauth2.enabled = true;
    app.save(c);
  },
  (app) => {
    const c = app.findCollectionByNameOrId("users");
    c.oauth2.enabled = false;
    app.save(c);
  },
);
