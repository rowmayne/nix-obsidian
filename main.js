const { Plugin, Notice, PluginSettingTab, Setting } = require('obsidian');

const DEFAULT_SETTINGS = {
  //export
  exportFileName: 'obsidian.nix',
  openAfterExport: true,
  //content
  includeAppConfig: true,
  includeAppearance: true,
  includeCorePlugins: true,
  includeGraph: true,
  includeWorkspace: true,
  includeHotkeys: true,
  includePlugins: true,
  includePluginSettings: true,
  //workspace
  stripWorkspaceFields: true,
  //nixos
  generateNixosFiles: false,
  nixosActivateFileName: 'obsidian-activate.sh',
};

class NixExporterPlugin extends Plugin {
  async onload() {
    await this.loadSettings();

    this.addCommand({
      id: 'export-settings-as-nix',
      name: 'Export settings as Nix file',
      callback: () => this.exportAsNix(),
    });

    this.addCommand({
      id: 'import-settings-from-nix',
      name: 'Import settings from Nix file',
      callback: () => this.importFromNix(),
    });

    this.addSettingTab(new NixObsidianSettingTab(this.app, this));
  }

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  async exportAsNix() {
    try {
      const nixContent = await this.buildNixConfig();
      const exportFile = this.settings.exportFileName;
      await this.saveFile(exportFile, nixContent);

      if (this.settings.generateNixosFiles) {
        const activateScript = this.generateActivateScript();
        await this.saveFile(this.settings.nixosActivateFileName, activateScript);
        new Notice(`Exported ${exportFile} and ${this.settings.nixosActivateFileName}`);
      } else {
        new Notice(`Exported ${exportFile}`);
      }

      if (this.settings.openAfterExport) {
        const file = this.app.vault.getAbstractFileByPath(exportFile);
        if (file) {
          this.app.workspace.openLinkText(exportFile, '', false);
        }
      }
    } catch (error) {
      new Notice('Export failed: ' + error.message);
      console.error('Nix export error:', error);
    }
  }

  async buildNixConfig() {
    const configDir = this.app.vault.configDir || '.obsidian';
    const timestamp = new Date().toISOString().split('T')[0];

    const configFileMap = [
      { file: 'app.json', key: 'app', enabled: this.settings.includeAppConfig },
      { file: 'appearance.json', key: 'appearance', enabled: this.settings.includeAppearance },
      { file: 'core-plugins.json', key: 'core-plugins', enabled: this.settings.includeCorePlugins },
      { file: 'graph.json', key: 'graph', enabled: this.settings.includeGraph },
      { file: 'workspace.json', key: 'workspace', enabled: this.settings.includeWorkspace },
      { file: 'hotkeys.json', key: 'hotkeys', enabled: this.settings.includeHotkeys },
    ];

    const config = {};
    for (const { file, key, enabled } of configFileMap) {
      if (!enabled) continue;
      const filePath = `${configDir}/${file}`;
      try {
        const exists = await this.app.vault.adapter.exists(filePath);
        if (exists) {
          const content = await this.app.vault.adapter.read(filePath);
          config[key] = JSON.parse(content);
        }
      } catch {
        // ignore missing/invalid config files
      }
    }

    //strip ephemeral workspace fields that differ per machine
    if (this.settings.stripWorkspaceFields && config.workspace) {
      delete config.workspace.lastOpenFiles;
      delete config.workspace.active;
      delete config.workspace.main;
      delete config.workspace.left;
      delete config.workspace.right;
      delete config.workspace['left-ribbon'];
    }

    const plugins = {};
    if (this.settings.includePlugins) {
      const pluginsDir = `${configDir}/plugins`;
      try {
        const pluginsDirExists = await this.app.vault.adapter.exists(pluginsDir);
        if (pluginsDirExists) {
          const pluginFolders = await this.app.vault.adapter.list(pluginsDir);
          for (const pluginFullPath of pluginFolders.folders) {
            const pluginId = pluginFullPath.split('/').pop();
            const manifestPath = `${pluginsDir}/${pluginId}/manifest.json`;
            const dataPath = `${pluginsDir}/${pluginId}/data.json`;

            const manifest = await this.readJsonFile(manifestPath);
            const settings = this.settings.includePluginSettings
              ? await this.readJsonFile(dataPath)
              : null;

            plugins[pluginId] = {
              manifest: manifest || {},
              settings: settings || null,
            };
          }
        }
      } catch {
        // ignore missing plugins dir
      }
    }

    const nixLines = [
      `# Obsidian Nix Export - generated ${timestamp}`,
      ``,
      `{`,
      `  config = ${this.jsonToNix(config, 2)};`,
      ``,
      `  plugins = ${this.jsonToNix(plugins, 2)};`,
      `}`,
    ];

    return nixLines.join('\n');
  }

  async readJsonFile(filePath) {
    try {
      const exists = await this.app.vault.adapter.exists(filePath);
      if (!exists) return null;
      const content = await this.app.vault.adapter.read(filePath);
      return JSON.parse(content);
    } catch {
      return null;
    }
  }

  jsonToNix(value, indentLevel = 0) {
    const indent = '  '.repeat(indentLevel);
    const nextIndent = '  '.repeat(indentLevel + 1);

    if (value === null) {
      return 'null';
    }

    if (typeof value === 'boolean') {
      return value ? 'true' : 'false';
    }

    if (typeof value === 'number') {
      return String(value);
    }

    if (typeof value === 'string') {
      return this.nixEscapeString(value);
    }

    if (Array.isArray(value)) {
      if (value.length === 0) {
        return '[ ]';
      }
      const items = value.map(
        (item) => `${nextIndent}${this.jsonToNix(item, indentLevel + 1)}`
      );
      return `[\n${items.join('\n')}\n${indent}]`;
    }

    if (typeof value === 'object') {
      const keys = Object.keys(value).sort();
      if (keys.length === 0) {
        return '{ }';
      }

      const pairs = keys.map((key) => {
        const val = value[key];
        const keyStr = this.nixQuoteKey(key);
        const valStr = this.jsonToNix(val, indentLevel + 1);
        return `${nextIndent}${keyStr} = ${valStr};`;
      });

      return `{\n${pairs.join('\n')}\n${indent}}`;
    }

    return 'null';
  }

  nixEscapeString(str) {
    const escaped = str
      .replace(/\\/g, '\\\\')
      .replace(/"/g, '\\"')
      .replace(/\$/g, '\\$')
      .replace(/\n/g, '\\n')
      .replace(/\t/g, '\\t');
    return `"${escaped}"`;
  }

  nixQuoteKey(key) {
    //nix identifiers: [a-zA-Z_][a-zA-Z0-9_'-]*
    if (/^[a-zA-Z_][a-zA-Z0-9_'-]*$/.test(key)) {
      return key;
    }
    return this.nixEscapeString(key);
  }

  generateActivateScript() {
    return `#!/usr/bin/env bash
# Obsidian Nix Activation Script
# Applies settings from obsidian-export.nix to ~/.obsidian/

set -euo pipefail

# Find obsidian-export.nix
if [[ $# -gt 0 ]]; then
  NIX_FILE="$1"
else
  # Try common locations
  if [[ -f "$HOME/dotfiles/obsidian-export.nix" ]]; then
    NIX_FILE="$HOME/dotfiles/obsidian-export.nix"
  elif [[ -f "/etc/obsidian-export.nix" ]]; then
    NIX_FILE="/etc/obsidian-export.nix"
  elif [[ -f "./obsidian-export.nix" ]]; then
    NIX_FILE="./obsidian-export.nix"
  else
    echo "Error: obsidian-export.nix not found"
    echo "Usage: obsidian-activate.sh [path/to/obsidian-export.nix]"
    exit 1
  fi
fi

if [[ ! -f "$NIX_FILE" ]]; then
  echo "Error: File not found: $NIX_FILE"
  exit 1
fi

OBSIDIAN_CONFIG="$HOME/.obsidian"
mkdir -p "$OBSIDIAN_CONFIG"

echo "Applying Obsidian settings from: $NIX_FILE"

# Evaluate Nix file to JSON using nix eval
if ! command -v nix &> /dev/null; then
  echo "Error: nix not found. Required for parsing obsidian-export.nix"
  exit 1
fi

# Extract config and plugins from Nix file
eval_output=$(nix eval --json --impure --expr "import \\"$NIX_FILE\\"" 2>/dev/null || true)

if [[ -z "$eval_output" ]]; then
  echo "Error: Failed to evaluate Nix file"
  echo "Make sure it's valid Nix syntax and nix is installed"
  exit 1
fi

# Write config files
echo "$eval_output" | jq -r '.config | to_entries[] | "\\(.key) \\(.value | @json)"' | while read key value; do
  echo "$value" | jq . > "$OBSIDIAN_CONFIG/\${key}.json"
  echo "  ✓ Applied \${key}.json"
done

# Write plugin files
mkdir -p "$OBSIDIAN_CONFIG/plugins"
echo "$eval_output" | jq -r '.plugins | to_entries[] | "\\(.key) \\(.value | @json)"' | while read pluginId pluginData; do
  PLUGIN_DIR="$OBSIDIAN_CONFIG/plugins/$pluginId"
  mkdir -p "$PLUGIN_DIR"

  # Write manifest
  echo "$pluginData" | jq '.manifest' > "$PLUGIN_DIR/manifest.json"
  echo "Applied plugins/\${pluginId}/manifest.json"

  # Write settings if not null
  if [[ $(echo "$pluginData" | jq '.settings | type') != "null" ]]; then
    echo "$pluginData" | jq '.settings' > "$PLUGIN_DIR/data.json"
    echo "Applied plugins/\${pluginId}/data.json"
  fi
done

echo "Obsidian settings restored successfully!"
echo "Restart Obsidian to apply changes."
`;
  }

  async saveFile(filename, content) {
    await this.app.vault.adapter.write(filename, content);
  }

  async importFromNix() {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.nix';
    input.onchange = (e) => {
      const file = e.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = async (event) => {
        try {
          const nixContent = event.target.result;
          const data = this.parseNix(nixContent);
          await this.applySettings(data);
          new Notice('Settings imported. Reload Obsidian to apply.');
        } catch (error) {
          new Notice('Import failed: ' + error.message);
          console.error('Nix import error:', error);
        }
      };
      reader.readAsText(file);
    };
    input.click();
  }

  parseNix(content) {
    const lines = content
      .split('\n')
      .filter((line) => !line.trim().startsWith('#'))
      .join('\n');

    const parser = new NixParser(lines);
    return parser.parseValue();
  }

  async applySettings(data) {
    const configDir = this.app.vault.configDir || '.obsidian';

    if (data.config) {
      for (const [key, value] of Object.entries(data.config)) {
        const filePath = `${configDir}/${key}.json`;
        await this.app.vault.adapter.write(filePath, JSON.stringify(value, null, 2));
      }
    }

    if (data.plugins) {
      for (const [pluginId, pluginData] of Object.entries(data.plugins)) {
        const pluginDir = `${configDir}/plugins/${pluginId}`;
        await this.app.vault.adapter.mkdir(pluginDir);

        if (pluginData.manifest && Object.keys(pluginData.manifest).length > 0) {
          await this.app.vault.adapter.write(
            `${pluginDir}/manifest.json`,
            JSON.stringify(pluginData.manifest, null, 2)
          );
        }

        if (pluginData.settings && pluginData.settings !== null) {
          await this.app.vault.adapter.write(
            `${pluginDir}/data.json`,
            JSON.stringify(pluginData.settings, null, 2)
          );
        }
      }
    }
  }
}

class NixObsidianSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();

    new Setting(containerEl).setName('Export').setHeading();

    new Setting(containerEl)
      .setName('Export file name')
      .setDesc('Name of the generated Nix file.')
      .addText((text) =>
        text
          .setPlaceholder('obsidian.nix')
          .setValue(this.plugin.settings.exportFileName)
          .onChange(async (value) => {
            this.plugin.settings.exportFileName = value.trim() || 'obsidian.nix';
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName('Open after export')
      .setDesc('Open the exported file in Obsidian after exporting.')
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.openAfterExport)
          .onChange(async (value) => {
            this.plugin.settings.openAfterExport = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl).setName('Content').setHeading();

    new Setting(containerEl)
      .setName('App config')
      .setDesc('Include app.json (editor settings, default view, etc.).')
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.includeAppConfig)
          .onChange(async (value) => {
            this.plugin.settings.includeAppConfig = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName('Appearance')
      .setDesc('Include appearance.json (theme, font, accent color).')
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.includeAppearance)
          .onChange(async (value) => {
            this.plugin.settings.includeAppearance = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName('Core plugins')
      .setDesc('Include core-plugins.json (which built-in plugins are enabled).')
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.includeCorePlugins)
          .onChange(async (value) => {
            this.plugin.settings.includeCorePlugins = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName('Graph settings')
      .setDesc('Include graph.json (graph view display settings).')
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.includeGraph)
          .onChange(async (value) => {
            this.plugin.settings.includeGraph = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName('Workspace')
      .setDesc('Include workspace.json (open tabs and panel layout).')
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.includeWorkspace)
          .onChange(async (value) => {
            this.plugin.settings.includeWorkspace = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName('Strip ephemeral workspace fields')
      .setDesc('Remove last open files, active file, and panel state - things that differ per machine.')
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.stripWorkspaceFields)
          .onChange(async (value) => {
            this.plugin.settings.stripWorkspaceFields = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName('Hotkeys')
      .setDesc('Include hotkeys.json (custom keyboard shortcuts).')
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.includeHotkeys)
          .onChange(async (value) => {
            this.plugin.settings.includeHotkeys = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName('Community plugins')
      .setDesc('Include installed plugin manifests.')
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.includePlugins)
          .onChange(async (value) => {
            this.plugin.settings.includePlugins = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName('Plugin settings')
      .setDesc('Include each plugin\'s data.json. Disable if plugin configs contain secrets.')
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.includePluginSettings)
          .onChange(async (value) => {
            this.plugin.settings.includePluginSettings = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl).setName('NixOS integration').setHeading();

    new Setting(containerEl)
      .setName('Generate NixOS integration files')
      .setDesc('Also export an activation script (obsidian-activate.sh) on each export.')
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.generateNixosFiles)
          .onChange(async (value) => {
            this.plugin.settings.generateNixosFiles = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName('Activation script file name')
      .setDesc('Name of the generated bash activation script.')
      .addText((text) =>
        text
          .setPlaceholder('obsidian-activate.sh')
          .setValue(this.plugin.settings.nixosActivateFileName)
          .onChange(async (value) => {
            this.plugin.settings.nixosActivateFileName = value.trim() || 'obsidian-activate.sh';
            await this.plugin.saveSettings();
          })
      );

  }
}

class NixParser {
  constructor(input) {
    this.input = input;
    this.pos = 0;
  }

  peek(offset = 0) {
    return this.input[this.pos + offset];
  }

  advance(count = 1) {
    this.pos += count;
  }

  skipWhitespace() {
    while (this.pos < this.input.length && /\s/.test(this.peek())) {
      this.advance();
    }
  }

  parseValue() {
    this.skipWhitespace();
    const ch = this.peek();

    if (ch === undefined) {
      throw new Error('Unexpected end of input');
    }

    if (ch === 'n' && this.input.slice(this.pos, this.pos + 4) === 'null') {
      this.advance(4);
      return null;
    }

    if (ch === 't' && this.input.slice(this.pos, this.pos + 4) === 'true') {
      this.advance(4);
      return true;
    }

    if (ch === 'f' && this.input.slice(this.pos, this.pos + 5) === 'false') {
      this.advance(5);
      return false;
    }

    if (ch === '"') {
      return this.parseString();
    }

    if (ch === '[') {
      return this.parseArray();
    }

    if (ch === '{') {
      return this.parseAttrSet();
    }

    if (/[-\d]/.test(ch)) {
      return this.parseNumber();
    }

    throw new Error(`Unexpected character: ${ch}`);
  }

  parseString() {
    this.advance(); //consume opening quote
    let result = '';

    while (this.pos < this.input.length) {
      const ch = this.peek();

      if (ch === '"') {
        this.advance();
        return result;
      }

      if (ch === '\\') {
        this.advance();
        const next = this.peek();
        if (next === 'n') {
          result += '\n';
          this.advance();
        } else if (next === 't') {
          result += '\t';
          this.advance();
        } else if (next === 'r') {
          result += '\r';
          this.advance();
        } else if (next === '\\') {
          result += '\\';
          this.advance();
        } else if (next === '"') {
          result += '"';
          this.advance();
        } else if (next === '$') {
          result += '$';
          this.advance();
        } else {
          result += next;
          this.advance();
        }
      } else {
        result += ch;
        this.advance();
      }
    }

    throw new Error('Unterminated string');
  }

  parseNumber() {
    let numStr = '';
    if (this.peek() === '-') {
      numStr += '-';
      this.advance();
    }

    while (this.pos < this.input.length && /\d/.test(this.peek())) {
      numStr += this.peek();
      this.advance();
    }

    if (this.peek() === '.') {
      numStr += '.';
      this.advance();
      while (this.pos < this.input.length && /\d/.test(this.peek())) {
        numStr += this.peek();
        this.advance();
      }
    }

    return parseFloat(numStr);
  }

  parseArray() {
    this.advance(); //consume [
    const array = [];

    this.skipWhitespace();
    if (this.peek() === ']') {
      this.advance();
      return array;
    }

    while (this.pos < this.input.length) {
      array.push(this.parseValue());
      this.skipWhitespace();

      if (this.peek() === ']') {
        this.advance();
        return array;
      }

      //optional comma between items
      if (this.peek() === ',') {
        this.advance();
      }
      this.skipWhitespace();
    }

    throw new Error('Unterminated array');
  }

  parseAttrSet() {
    this.advance(); //consume {
    const obj = {};

    this.skipWhitespace();
    if (this.peek() === '}') {
      this.advance();
      return obj;
    }

    while (this.pos < this.input.length) {
      this.skipWhitespace();

      let key;
      if (this.peek() === '"') {
        key = this.parseString();
      } else {
        //bare identifier
        key = '';
        while (this.pos < this.input.length && /[a-zA-Z0-9_'-]/.test(this.peek())) {
          key += this.peek();
          this.advance();
        }
      }

      this.skipWhitespace();

      if (this.peek() !== '=') {
        throw new Error(`Expected '=' after key '${key}'`);
      }
      this.advance();

      const value = this.parseValue();
      obj[key] = value;

      this.skipWhitespace();

      if (this.peek() !== ';') {
        throw new Error(`Expected ';' after value for key '${key}'`);
      }
      this.advance();

      this.skipWhitespace();

      if (this.peek() === '}') {
        this.advance();
        return obj;
      }
    }

    throw new Error('Unterminated attribute set');
  }
}

module.exports = NixExporterPlugin;
