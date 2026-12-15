const { join } = require("node:path");
const { PathBroker } = require("./path-policy.js");

function createBroker(plan) {
  return new PathBroker({
    allowedRoots: {
      source_repo: plan.source_repo,
      active_root: plan.active_root,
      active_release: plan.active_release,
      config: plan.config_path,
      persistent_parent: plan.persistent_parent,
      node_executable: plan.node_executable,
      npm_cli: plan.npm_cli,
      git_executable: plan.git_executable,
      tar_executable: plan.tar_executable,
      unshare_executable: plan.unshare_executable,
      mount_executable: plan.mount_executable,
      chroot_executable: plan.chroot_executable,
      systemctl_executable: plan.systemctl_executable,
      python_executable: plan.python_executable,
      cc_executable: plan.cc_executable,
      cxx_executable: plan.cxx_executable,
      make_executable: plan.make_executable,
      ar_executable: plan.ar_executable,
      node_gyp_root: plan.node_gyp_root,
      harness_root: join(__dirname),
      runtime_source_root: join(__dirname, "../version"),
      manifest_root: join(__dirname, "../../bin"),
    },
    deniedRoots: [
      join(plan.operator_home, "agents"), join(plan.operator_home, "sessions"), join(plan.operator_home, "memory"),
      join(plan.source_repo, "node_modules"),
    ],
  });
}

module.exports = { createBroker };
