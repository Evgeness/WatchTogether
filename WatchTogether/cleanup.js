// cleanup.js - запустите один раз
const fs = require('fs');
const path = require('path');

// Очищаем кэш require
Object.keys(require.cache).forEach(key => {
    delete require.cache[key];
});

console.log('Кэш очищен');