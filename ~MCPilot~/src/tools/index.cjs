"use strict";

const { createWebTools } = require("../web.cjs");
const { createFileTools } = require("./files.cjs");
const { createSystemTools } = require("./system.cjs");
const { createUtilTools } = require("./utils.cjs");

function createToolRegistry({ baseDir, logDir, logFile, rt, catalog, sec, health, peer, shared }) {
  const { ok, err, sleep, escapePsString, execAsync, execFileAsync, replaceFileAtomically } = shared;

  let activeHttpPort = Number(process.env.MCPILOT_PORT) || 7878;
  const webSvc = createWebTools({ rt, sec, logDir, ok, err, replaceFileAtomically });
  const sysSvc = createSystemTools({
    baseDir,
    logDir,
    logFile,
    rt,
    sec,
    health,
    getActiveHttpPort: () => activeHttpPort,
    ok,
    err,
    sleep,
    escapePsString,
    execAsync,
    execFileAsync
  });
  const fileSvc = createFileTools({ rt, ps: sysSvc.ps, ok, err, execFileAsync, escapePsString });

  const tools = Object.create(null);
  const utilSvc = createUtilTools({ rt, catalog, getTools: () => tools, ok, err });

  Object.assign(
    tools,
    webSvc.webTools,
    fileSvc.fileTools,
    sysSvc.systemTools,
    utilSvc.utilTools,
    { transfer_file_tunnel: peer.transfer_file_tunnel }
  );

  return {
    tools,
    setActiveHttpPort: port => {
      activeHttpPort = port;
      webSvc.setActiveHttpPort(port);
    }
  };
}

module.exports = { createToolRegistry };
