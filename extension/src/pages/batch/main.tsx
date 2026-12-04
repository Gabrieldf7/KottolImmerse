import { render } from "preact";
import { BatchApp } from "./BatchApp";
import "../popup/popup.css";
import "./batch.css";

render(<BatchApp />, document.getElementById("app")!);
