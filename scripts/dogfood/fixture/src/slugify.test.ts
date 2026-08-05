import { slugify } from "./slugify.js";

if (slugify("Hello World") !== "hello-world") throw new Error("baseline words must slugify");
