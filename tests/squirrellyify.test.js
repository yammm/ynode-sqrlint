import assert from "node:assert/strict";
import test from "node:test";

import { discoverRegistrations } from "../src/squirrellyify.js";

const header = `
import path from "node:path";
import { fileURLToPath } from "node:url";
import render from "@ynode/squirrellyify";
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
`;
function discover(code, files, patterns = []) {
    return discoverRegistrations(
        header + code,
        { entry: "src/views.js", namespacedPartials: patterns },
        process.cwd(),
        new Set(files),
    );
}

test("static registration follows plugin directory order, namespace overrides, and partial names", () => {
    const data = discover(
        `
 const helpers={ price(){}, ["currency"]:fn, [dynamic]:fn };
 const opts={
 templates:"pages",
 partials:[
 path.join(__dirname,"shared"),
 {dir:"overrides",namespace:false},
 {dir:"lib",namespace:true},
 {dir:"core",namespace:"/ui/"},
 {dir:"ignored",namespace:runtime()},
 ...loadOtherDirectories()
 ],
 partialsNamespace:false,
 sqrl:{helpers,filters:{shortDate:fn}}
 };
 app.register(render,opts);
 `,
        [
            "pages/page.sqrl",
            "src/shared/card.sqrl",
            "src/shared/logo.sqrl",
            "overrides/card.sqrl",
            "lib/item.sqrl",
            "core/nested/name.sqrl",
            "ignored/other.sqrl",
        ],
    );
    assert.deepEqual(data, {
        helpers: ["price", "currency"],
        filters: ["shortDate"],
        templates: {
            card: "overrides/card.sqrl",
            logo: "src/shared/logo.sqrl",
            "lib/item": "lib/item.sqrl",
            "ui/nested/name": "core/nested/name.sqrl",
        },
    });
});

test("module URL wrappers and explicit dynamic directories respect recursion and extension", () => {
    const data = discover(
        `
 export default async function views(app){
 const dir = p=>fileURLToPath(new URL(p,import.meta.url));
 await app.register(render,{partials:[dir("./views"),...await getDirectories()],partialsNamespace:true,partialsRecursive:false,defaultExtension:".html"});
 }
 `,
        [
            "src/views/ok.html",
            "src/views/sub/no.html",
            "src/views/ignored.sqrl",
            "src/shop/partials/price.html",
            "src/shop/partials/sub/deep.html",
        ],
        ["src/*/partials"],
    );
    assert.deepEqual(data.templates, {
        "views/ok": "src/views/ok.html",
        "shop/price": "src/shop/partials/price.html",
    });
});

test("unrelated registrations, shadowed imports, and ambiguous plugin registrations never supply names", () => {
    for (const code of [
        'app.register(other,{partials:"views"})',
        'function example(render){app.register(render,{partials:"views"})}',
        "app.register(render,{}); app.register(render,{})",
        "app.register(render,buildOptions())",
    ]) {
        assert.throws(() => discover(code, []), /Expected/u);
    }
});

test("options, nested object properties and path wrappers retain declaration scope", () => {
    const result = discover(
        `
 const dir="shared";
 const root=import.meta.dirname;
 const folder=name=>path.join(root,name);
 const helpers={original(){}};
 const options={partials:[dir,folder("more")],sqrl:{helpers}};
 function views(app){
   const dir="local",root="wrong",helpers={shadow(){}};
   app.register(render,options);
 }
 `,
        ["shared/header.sqrl", "local/wrong.sqrl", "src/more/card.sqrl", "wrong/more/wrong.sqrl"],
    );
    assert.deepEqual(result.templates, {
        header: "shared/header.sqrl",
        card: "src/more/card.sqrl",
    });
    assert.deepEqual(result.helpers, ["original"]);
});

test("unknown bindings and cycles never fall back to shadowed outer values", () => {
    const files = ["shared/item.sqrl"];
    for (const code of [
        'const dir="shared"; function views(app,{dir}){app.register(render,{partials:dir})}',
        'const dir="shared"; function views(app){const dir=runtime();app.register(render,{partials:dir})}',
        "const first=second,second=first; app.register(render,{partials:first})",
        'import dir from "./settings.js"; app.register(render,{partials:dir})',
    ]) {
        assert.deepEqual(discover(code, files).templates, {});
    }
});
