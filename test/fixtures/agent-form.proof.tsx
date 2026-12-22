import { createRoot } from "react-dom/client";
import { useEffect, useState } from "react";
import { useForm } from "@tanstack/react-form";
import { connectApp } from "@fungi.computer/agar-browser";
import { registerCatalog } from "@fungi.computer/agar";
import { formCommand } from "@fungi.computer/caps/form-command";
import * as z from "zod";

const app = await connectApp({ host: "parent" });
let submissions = 0;
function Profile() {
  const [saved, setSaved] = useState("");
  const form = useForm({
    defaultValues: { name: "" },
    validators: {
      onSubmitAsync: ({ value }) =>
        Promise.resolve(
          value.name.length < 2
            ? "Name needs at least two letters."
            : undefined,
        ),
    },
    onSubmit: ({ value }) => {
      submissions += 1;
      setSaved(value.name);
    },
  });
  useEffect(
    () =>
      registerCatalog(app.commands, [
        formCommand({
          id: "profile",
          title: "Save profile",
          category: "Profile",
          projections: { agent: {} },
          form,
          fields: z.object({ name: z.string() }),
        }),
      ]),
    [form],
  );
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        void form.handleSubmit();
      }}
    >
      <form.Field name="name">
        {(field) => (
          <label>
            Name
            <input
              value={field.state.value}
              onChange={(event) => {
                field.handleChange(event.currentTarget.value);
              }}
            />
          </label>
        )}
      </form.Field>
      <button type="submit">Save</button>
      <output>{saved}</output>
    </form>
  );
}
const container = document.querySelector("#root");
if (!container) throw new Error("Missing App container");
const root = createRoot(container);
root.render(<Profile />);
Object.assign(globalThis, {
  submissions: () => submissions,
  unmount: () => {
    root.unmount();
  },
});
