import { connectApp } from "@fungi.computer/agar-browser";

const app = await connectApp({ host: "parent" });
console.log(app.context.get().computerName);
app.dispose();
