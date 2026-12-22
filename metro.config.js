const path = require('path');
const { getDefaultConfig } = require('expo/metro-config');

const config = getDefaultConfig(__dirname);
const supabaseDir = path.join(__dirname, 'supabase').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
config.resolver.blockList = [].concat(config.resolver.blockList ?? [], [new RegExp('^' + supabaseDir + '[\\\\/].*')]);

module.exports = config;
