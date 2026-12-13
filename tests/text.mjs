/** English interpolation and plural forms. */
import { checker, load } from '../tools/load.mjs';

const { interpolate, pluralize } = await load('core/text');
const { check, done } = checker();
check('interpolates named text', interpolate('Hello, {name}.', { name: 'Ada' }), 'Hello, Ada.');
check('keeps an unknown placeholder', interpolate('Hello, {name}.'), 'Hello, {name}.');
check('formats an English singular', pluralize('{count} item', '{count} items', 1), '1 item');
check('formats an English plural', pluralize('{count} item', '{count} items', 3), '3 items');
check('formats grouped counts in English', pluralize('{count} item', '{count} items', 1200), '1,200 items');
done('text');
