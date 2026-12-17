// Sets the access rules on users.
migrate(
  (app) => {
    const c = app.findCollectionByNameOrId("users");
    c.listRule = "id = @request.auth.id";
    c.viewRule = "id = @request.auth.id";
    c.updateRule = "id = @request.auth.id && @request.body.role:isset = false";
    c.deleteRule = null;
    app.save(c);
  },
  (app) => {
    const c = app.findCollectionByNameOrId("users");
    c.listRule = "id = @request.auth.id";
    c.viewRule = "id = @request.auth.id";
    c.updateRule = "id = @request.auth.id";
    c.deleteRule = "id = @request.auth.id";
    app.save(c);
  },
);
