// Allows OAuth accounts without an email.
migrate(
  (app) => {
    const c = app.findCollectionByNameOrId("users");
    c.fields.getByName("email").required = false;
    c.passwordAuth.enabled = false;
    c.createRule = '@request.context = "oauth2" && @request.body.role:isset = false';
    c.oauth2.mappedFields.name = "";
    c.oauth2.mappedFields.username = "name";
    app.save(c);
  },
  (app) => {
    const c = app.findCollectionByNameOrId("users");
    c.fields.getByName("email").required = true;
    c.passwordAuth.enabled = true;
    c.createRule = "";
    c.oauth2.mappedFields.name = "name";
    c.oauth2.mappedFields.username = "";
    app.save(c);
  },
);
