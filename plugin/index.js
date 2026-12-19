/**
 * @format
 */

import { AppRegistry, Image } from "react-native";
import { PluginManager } from "sn-plugin-lib";
import App, { pluginController } from "./App";
import { installShortcuts } from "./src/bridge/shortcuts";
import { name as appName } from "./app.json";
import {
  BUTTON_ID_MANUAL,
  BUTTON_ID_OPEN_LATEST,
  hostActionQueue,
  BUTTON_ID_SEND_LASSO,
  BUTTON_ID_SEND_PAGE,
  BUTTON_ID_SEND_REVIEW,
} from "./src/bridge/eventBus";
import { attachSupernoteListeners } from "./src/runtime/supernoteBridge";

AppRegistry.registerComponent(appName, () => App);

PluginManager.init();

installShortcuts(hostActionQueue, pluginController(), PluginManager);

attachSupernoteListeners();

PluginManager.registerConfigButton();

PluginManager.registerButton(1, ["NOTE", "DOC"], {
  id: BUTTON_ID_OPEN_LATEST,
  name: "Open latest",
  icon: Image.resolveAssetSource(require("./assets/icon.png")).uri,
  showType: 0,
});

PluginManager.registerButton(1, ["DOC"], {
  id: BUTTON_ID_SEND_REVIEW,
  name: "Send review",
  icon: Image.resolveAssetSource(require("./assets/icon_send.png")).uri,
  showType: 0,
});

PluginManager.registerButton(1, ["NOTE"], {
  id: BUTTON_ID_SEND_PAGE,
  name: "Send review",
  icon: Image.resolveAssetSource(require("./assets/icon_send.png")).uri,
  showType: 0,
});

PluginManager.registerButton(1, ["NOTE", "DOC"], {
  id: BUTTON_ID_MANUAL,
  name: "Manual",
  icon: Image.resolveAssetSource(require("./assets/icon.png")).uri,
  showType: 1,
});

PluginManager.registerButton(2, ["NOTE", "DOC"], {
  id: BUTTON_ID_SEND_LASSO,
  name: "Send",
  icon: Image.resolveAssetSource(require("./assets/icon_send.png")).uri,
  editDataTypes: [0, 1, 2, 3, 4, 5],
  showType: 1,
});
