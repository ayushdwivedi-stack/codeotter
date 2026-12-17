// Adds the role to users.
migrate(
  (app) => {
    const c = app.findCollectionByNameOrId("users");
    c.fields.add(new SelectField({ name: "role", values: ["owner", "admin", "developer"], maxSelect: 1 }));
    app.save(c);
  },
  (app) => {
    const c = app.findCollectionByNameOrId("users");
    c.fields.removeByName("role");
    app.save(c);
  },
);
