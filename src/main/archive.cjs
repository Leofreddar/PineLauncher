const archivePattern = /(?:\.(?:rar|zipx?|7z)(?:\.\d{3})?|\.(?:z|r)\d{2}|\.part\d+)$/i;

function archiveFilename(value) {
  return typeof value === 'string' && value.length <= 180 &&
    /^[\p{L}\d_][\p{L}\d ._()+,'\[\]-]*$/u.test(value) && archivePattern.test(value) &&
    !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\s*\.|$)/i.test(value) ? value : null;
}

function partNumber(name) {
  return Number(name.match(/\.part(\d+)|\.(\d{3})$|\.[rz](\d{2})$/i)?.slice(1).find(Boolean) || 0);
}

module.exports = { archivePattern, archiveFilename, partNumber };
