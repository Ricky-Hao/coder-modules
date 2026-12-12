mock_provider "coder" {
  mock_data "coder_workspace" {
    defaults = {
      id         = "11111111-1111-4111-8111-111111111111"
      access_url = "https://coder.example.invalid"
    }
  }
}

run "agent_only" {
  command = plan
  variables {
    agent_id = "22222222-2222-4222-8222-222222222222"
  }
  assert {
    condition     = coder_script.opencode.start_blocks_login && coder_script.opencode.run_on_start
    error_message = "Default startup must own blocking installation and PATH setup."
  }
  assert {
    condition     = local.bundle_config.install_root == ""
    error_message = "HOME must be resolved at runtime."
  }
  assert {
    condition     = local.bundle_config.workspace_id == data.coder_workspace.me.id
    error_message = "Workspace identity must be derived internally."
  }
  assert {
    condition     = coder_app.task_activity[0].agent_id == var.agent_id && coder_app.task_activity[0].hidden && coder_app.task_activity[0].slug == "opencode-tasks" && coder_app.task_activity[0].url == null && local.bundle_config.task_activity.url == data.coder_workspace.me.access_url && local.bundle_config.task_activity.app_slug == coder_app.task_activity[0].slug
    error_message = "Detached task activity requires its own hidden app without a business URL, using the workspace access URL."
  }
  assert {
    condition = var.runtime_profile == "env" && local.release == {
      tag    = "v2.5.1"
      asset  = "opencode-linux-x64-baseline.tar.gz"
      sha256 = "44fb9fb3de611c98ea42a1f5b5fc016952044f69afafd392b86f867b64291def"
    }
    error_message = "Default profile and public release pin changed."
  }
  assert {
    condition     = output.opencode_command == "\"$HOME\"/.coder-opencode/bin/opencode"
    error_message = "Automation must not rely on agent PATH."
  }
  assert {
    condition     = output.opencode_task_command == "\"$HOME\"/.coder-opencode/bin/opencode-task" && alltrue([for name in ["task.mjs", "task-worker.mjs", "task-launch.mjs", "diagnostics.py"] : contains(keys(local.bundle_files), name)])
    error_message = "Detached task wrapper and runtime must be bundled together."
  }
}

run "dedicated_mount" {
  command = plan
  variables {
    agent_id        = "22222222-2222-4222-8222-222222222222"
    install_root    = "/mnt/opencode/toolset"
    runtime_profile = "none"
  }
  assert {
    condition     = output.acpx_command == "'/mnt/opencode/toolset'/bin/acpx"
    error_message = "Persistent automation command must be absolute."
  }
  assert {
    condition     = output.opencode_task_command == "'/mnt/opencode/toolset'/bin/opencode-task"
    error_message = "Detached task command must follow the persistent root."
  }
}

run "activity_disabled" {
  command = plan
  variables {
    agent_id      = "22222222-2222-4222-8222-222222222222"
    task_activity = false
  }
  assert {
    condition     = length(coder_app.task_activity) == 0 && local.bundle_config.task_activity == null
    error_message = "Opting out must omit both app registration and runtime activity configuration."
  }
}

run "quoted_mount" {
  command = plan
  variables {
    agent_id     = "22222222-2222-4222-8222-222222222222"
    install_root = "/mnt/test ' $HOME $(false)/toolset"
  }
}

run "prepared_mount" {
  command = plan
  variables {
    agent_id     = "22222222-2222-4222-8222-222222222222"
    install_root = "/mnt/opencode/toolset"
    dedicated_volume = {
      mount_path   = "/mnt/opencode"
      workspace_id = "11111111-1111-4111-8111-111111111111"
    }
  }
  assert {
    condition     = startswith(output.volume_prepare_script, file("${path.module}/scripts/prepare_volume.py"))
    error_message = "Preparation must be the actual module-owned helper, known at plan time."
  }
}

run "invalid_preparation_scope" {
  command = plan
  variables {
    agent_id = "22222222-2222-4222-8222-222222222222"
    dedicated_volume = {
      mount_path   = "/mnt"
      workspace_id = "test-workspace"
    }
  }
  expect_failures = [var.dedicated_volume]
}

run "invalid_root" {
  command = plan
  variables {
    agent_id     = "22222222-2222-4222-8222-222222222222"
    install_root = "/mnt/../toolset"
  }
  expect_failures = [var.install_root]
}

run "invalid_release" {
  command = plan
  variables {
    agent_id = "22222222-2222-4222-8222-222222222222"
    release = {
      tag    = "v2.5.1"
      asset  = "mismatched.tar.gz"
      sha256 = "not-a-digest"
    }
  }
  expect_failures = [var.release]
}

run "legacy_release_override_rejected" {
  command = plan
  variables {
    agent_id = "22222222-2222-4222-8222-222222222222"
    release = {
      tag    = "v2.2.0-ricky.1"
      asset  = "opencode-linux-x64-baseline-v2.2.0-ricky.1.tar.gz"
      sha256 = "09ed8c564754413a7296c12ce147c4b60d98456dc3815db71b399e093ad7ddcd"
    }
  }
  expect_failures = [var.release]
}

run "oversized_startup" {
  command = plan
  variables {
    agent_id = "22222222-2222-4222-8222-222222222222"
    # A synthetic canonical path grows the actual compressed payload beyond budget.
    # Plan only: this existing input never reaches installation or the filesystem.
    install_root = "/mnt/${join("/", [for index in range(1024) : sha256(tostring(index))])}/toolset"
  }
  expect_failures = [coder_script.opencode]
}
