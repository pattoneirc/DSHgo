// ES2023/ES2024 shims injected before DSH boots.
//
// The workbench client targets modern Chromium and uses Array.prototype.toSorted,
// Promise.withResolvers, Object.groupBy and friends. On an older Android WebView
// (e.g. Chrome 104, still common on Android 13) those are undefined, so a plugin's
// apply() throws, React swallows the slot error, and the panel silently renders
// nothing: no assistant text, no file-resource provider, "文件资源服务不可用".
//
// Every shim is feature-detected and non-enumerable, so a modern browser is left
// untouched. Keep this file dependency-free: it runs before anything else.
(function () {
  function define(target, name, value) {
    if (target === undefined || target === null) return;
    if (Object.prototype.hasOwnProperty.call(target, name)) return;
    try {
      Object.defineProperty(target, name, {
        value: value, writable: true, configurable: true, enumerable: false,
      });
    } catch (e) {
      try { target[name] = value; } catch (e2) {}
    }
  }

  var arrayLike = ['push', 'pop', 'shift', 'unshift', 'splice', 'slice', 'concat', 'indexOf', 'lastIndexOf', 'forEach', 'map', 'filter', 'some', 'every', 'reduce', 'reduceRight', 'join', 'reverse', 'sort', 'find', 'findIndex', 'includes', 'flat', 'flatMap', 'fill', 'copyWithin', 'keys', 'values', 'entries', 'at'];

  function toInteger(value) {
    var n = Number(value);
    if (Number.isNaN(n)) return 0;
    if (!Number.isFinite(n)) return n > 0 ? Number.MAX_SAFE_INTEGER : -Number.MAX_SAFE_INTEGER;
    return n < 0 ? Math.ceil(n) : Math.floor(n);
  }

  function relativeIndex(length, index) {
    var i = toInteger(index);
    return i < 0 ? Math.max(length + i, 0) : Math.min(i, length);
  }

  // Array.prototype.toSorted / toReversed / toSpliced / with — ES2023.
  define(Array.prototype, 'toSorted', function toSorted(compare) {
    if (this === null || this === undefined) throw new TypeError('Array.prototype.toSorted called on null or undefined');
    var copy = Array.prototype.slice.call(this);
    return copy.sort(compare);
  });
  define(Array.prototype, 'toReversed', function toReversed() {
    if (this === null || this === undefined) throw new TypeError('Array.prototype.toReversed called on null or undefined');
    return Array.prototype.slice.call(this).reverse();
  });
  define(Array.prototype, 'toSpliced', function toSpliced(start, deleteCount) {
    if (this === null || this === undefined) throw new TypeError('Array.prototype.toSpliced called on null or undefined');
    var copy = Array.prototype.slice.call(this);
    var args = Array.prototype.slice.call(arguments);
    copy.splice.apply(copy, args);
    return copy;
  });
  define(Array.prototype, 'with', function withAt(index, value) {
    if (this === null || this === undefined) throw new TypeError('Array.prototype.with called on null or undefined');
    var copy = Array.prototype.slice.call(this);
    var i = toInteger(index);
    var at = i < 0 ? copy.length + i : i;
    if (at < 0 || at >= copy.length) throw new RangeError('Invalid index : ' + index);
    copy[at] = value;
    return copy;
  });

  // Array.prototype.findLast / findLastIndex — ES2022, missing before Chrome 97.
  define(Array.prototype, 'findLast', function findLast(predicate, thisArg) {
    if (this === null || this === undefined) throw new TypeError('Array.prototype.findLast called on null or undefined');
    if (typeof predicate !== 'function') throw new TypeError('predicate must be a function');
    for (var i = this.length - 1; i >= 0; i--) {
      if (predicate.call(thisArg, this[i], i, this)) return this[i];
    }
    return undefined;
  });
  define(Array.prototype, 'findLastIndex', function findLastIndex(predicate, thisArg) {
    if (this === null || this === undefined) throw new TypeError('Array.prototype.findLastIndex called on null or undefined');
    if (typeof predicate !== 'function') throw new TypeError('predicate must be a function');
    for (var i = this.length - 1; i >= 0; i--) {
      if (predicate.call(thisArg, this[i], i, this)) return i;
    }
    return -1;
  });

  // Array.prototype.at / String.prototype.at — ES2022.
  define(Array.prototype, 'at', function at(index) {
    if (this === null || this === undefined) throw new TypeError('Array.prototype.at called on null or undefined');
    var i = toInteger(index);
    var length = this.length >>> 0;
    var k = i < 0 ? length + i : i;
    if (k < 0 || k >= length) return undefined;
    return this[k];
  });
  define(String.prototype, 'at', function at(index) {
    if (this === null || this === undefined) throw new TypeError('String.prototype.at called on null or undefined');
    var text = String(this);
    var i = toInteger(index);
    var k = i < 0 ? text.length + i : i;
    if (k < 0 || k >= text.length) return undefined;
    return text.charAt(k);
  });

  // Object.groupBy / Map.groupBy — ES2024.
  define(Object, 'groupBy', function groupBy(items, callback) {
    if (items === null || items === undefined) throw new TypeError('Object.groupBy called on null or undefined');
    if (typeof callback !== 'function') throw new TypeError('callback must be a function');
    var out = Object.create(null);
    var values = Array.prototype.slice.call(items);
    for (var i = 0; i < values.length; i++) {
      var key = String(callback(values[i], i));
      if (!Object.prototype.hasOwnProperty.call(out, key)) out[key] = [];
      out[key].push(values[i]);
    }
    return out;
  });
  define(Map, 'groupBy', function groupBy(items, callback) {
    if (items === null || items === undefined) throw new TypeError('Map.groupBy called on null or undefined');
    if (typeof callback !== 'function') throw new TypeError('callback must be a function');
    var out = new Map();
    var values = Array.prototype.slice.call(items);
    for (var i = 0; i < values.length; i++) {
      var key = callback(values[i], i);
      if (!out.has(key)) out.set(key, []);
      out.get(key).push(values[i]);
    }
    return out;
  });

  // Promise.withResolvers — ES2024 (Chrome 119).
  define(Promise, 'withResolvers', function withResolvers() {
    var resolve, reject;
    var promise = new Promise(function (res, rej) { resolve = res; reject = rej; });
    return { promise: promise, resolve: resolve, reject: reject };
  });

  // Array.fromAsync — ES2024 (Chrome 121).
  define(Array, 'fromAsync', function fromAsync(items, mapFn, thisArg) {
    return (async function inner() {
      var out = [];
      var index = 0;
      if (items !== null && items !== undefined && typeof items[Symbol.asyncIterator] === 'function') {
        for await (var value of items) {
          out.push(mapFn ? await mapFn.call(thisArg, value, index++) : value);
        }
        return out;
      }
      for (var each of items) {
        out.push(mapFn ? await mapFn.call(thisArg, each, index++) : each);
      }
      return out;
    })();
  });

  // Set methods — ES2025, present from Chrome 122.
  function setOf(iterable) { return new Set(iterable); }
  define(Set.prototype, 'union', function union(other) {
    var out = new Set(this);
    for (var value of setOf(other)) out.add(value);
    return out;
  });
  define(Set.prototype, 'intersection', function intersection(other) {
    var out = new Set();
    for (var value of this) if (setOf(other).has(value)) out.add(value);
    return out;
  });
  define(Set.prototype, 'difference', function difference(other) {
    var out = new Set();
    var exclude = setOf(other);
    for (var value of this) if (!exclude.has(value)) out.add(value);
    return out;
  });
  define(Set.prototype, 'symmetricDifference', function symmetricDifference(other) {
    var out = new Set(this);
    for (var value of setOf(other)) {
      if (out.has(value)) out.delete(value); else out.add(value);
    }
    return out;
  });
  define(Set.prototype, 'isSubsetOf', function isSubsetOf(other) {
    var candidate = setOf(other);
    for (var value of this) if (!candidate.has(value)) return false;
    return true;
  });
  define(Set.prototype, 'isSupersetOf', function isSupersetOf(other) {
    for (var value of setOf(other)) if (!this.has(value)) return false;
    return true;
  });
  define(Set.prototype, 'isDisjointFrom', function isDisjointFrom(other) {
    for (var value of setOf(other)) if (this.has(value)) return false;
    return true;
  });

  // Iterator helpers used by the gateway client — ES2025 (Chrome 122).
  var iteratorProto = typeof Iterator !== 'undefined' && Iterator.prototype ? Iterator.prototype : undefined;
  if (iteratorProto !== undefined) {
    define(iteratorProto, 'toArray', function toArray() {
      var out = [];
      for (var value of this) out.push(value);
      return out;
    });
    define(iteratorProto, 'map', function map(fn) {
      var source = this;
      return (function* () {
        for (var value of source) yield fn(value);
      })();
    });
    define(iteratorProto, 'filter', function filter(fn) {
      var source = this;
      return (function* () {
        for (var value of source) if (fn(value)) yield value;
      })();
    });
    define(iteratorProto, 'take', function take(limit) {
      var source = this;
      return (function* () {
        var i = 0;
        if (limit <= 0) return;
        for (var value of source) {
          yield value;
          if (++i >= limit) return;
        }
      })();
    });
    define(iteratorProto, 'drop', function drop(limit) {
      var source = this;
      return (function* () {
        var i = 0;
        for (var value of source) {
          if (i++ < limit) continue;
          yield value;
        }
      })();
    });
  }
  if (typeof Iterator !== 'undefined') {
    define(Iterator, 'from', function from(items) {
      return items[Symbol.iterator]();
    });
  }

  // Object.hasOwn — ES2022 (Chrome 93), cheap insurance for older WebViews.
  define(Object, 'hasOwn', function hasOwn(target, key) {
    if (target === null || target === undefined) throw new TypeError('Object.hasOwn called on null or undefined');
    return Object.prototype.hasOwnProperty.call(Object(target), key);
  });

  // Keep the unused helper referenced so a minifier-less pipeline is honest.
  void arrayLike;
})();
