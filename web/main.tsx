/**
 * Browser entry point (loaded by index.html): fonts, styles, then the app.
 */
import "@fontsource-variable/inter";
import { render } from "preact";
import { App } from "./app";
import "./styles.css";

render(<App />, document.getElementById("app")!);
