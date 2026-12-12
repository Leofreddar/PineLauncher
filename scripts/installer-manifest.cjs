const fs = require('node:fs');
const path = require('node:path');

const [folder, output] = process.argv.slice(2);
const commands = [];

function add(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === 'sources.json') continue;
    const file = path.join(directory, entry.name);
    const name = path.relative(folder, file);
    if (/["$\r\n]/.test(name)) throw new Error('Unsupported path in application package: ' + name);
    if (entry.isDirectory()) {
      add(file);
      commands.push('  RMDir "$INSTDIR\\' + name + '"');
    } else if (entry.isFile()) commands.push('  Delete "$INSTDIR\\' + name + '"');
    else throw new Error('Unsupported item in application package: ' + name);
  }
}

add(folder);
fs.writeFileSync(output, commands.join('\r\n') + '\r\n');
