app.controller('BrowserController', [
  '$scope', '$location', '$timeout', 'authService', 'dbService', 'undoService',
  function ($scope, $location, $timeout, authService, dbService, undoService) {

    // ── Auth / session guards ──────────────────────────────────────────────
    if (!authService.isLoggedIn()) { $location.path('/login'); return; }
    var connInfo = dbService.getConnectionInfo();
    if (!connInfo || !connInfo.database) { $location.path('/connect'); return; }

    // ── State ──────────────────────────────────────────────────────────────
    $scope.connectionInfo   = connInfo;
    $scope.appUser          = authService.getUser();
    $scope.databases        = [];
    $scope.activeDb         = connInfo.database;
    $scope.selectedTable    = null;
    $scope.tableColumns     = [];
    $scope.loadingDatabases = false;
    $scope.isLoading        = false;
    $scope.queryResult      = null;
    $scope.queryError       = null;
    $scope.queryMessage     = '';
    $scope.activeTab        = 'results';
    $scope.activityHistory  = [];
    $scope.historyLoading   = false;
    $scope.historyError     = null;
    $scope.statusMessage    = 'Ready';
    $scope.executionTime    = null;
    $scope.displayLimit     = 200;
    $scope.sortCol          = null;
    $scope.sortReverse      = false;
    $scope.dbFilter         = '';
    $scope.MAX_ROWS         = null;
    $scope.currentPage      = 1;
    $scope.lastExecutedSql  = '';
    $scope.jumpToPage       = null;
    $scope.editorHeight     = 240;
    $scope.rowLimitOptions  = [
      { value: null, label: 'No Limit' },
      { value: 10, label: '10' },
      { value: 50, label: '50' },
      { value: 100, label: '100' },
      { value: 200, label: '200' },
      { value: 300, label: '300' },
      { value: 400, label: '400' },
      { value: 500, label: '500' },
      { value: 1000, label: '1000' }
    ];
    var savedRowLimit = localStorage.getItem('sqlbr_row_limit');
    if (savedRowLimit === null || savedRowLimit === '' || savedRowLimit === 'null') {
      $scope.rowLimit = null;
    } else {
      var parsedSavedRowLimit = parseInt(savedRowLimit, 10);
      $scope.rowLimit = Number.isFinite(parsedSavedRowLimit) && parsedSavedRowLimit > 0
        ? parsedSavedRowLimit
        : null;
    }
    var isValidRowLimit = $scope.rowLimitOptions.some(function (opt) {
      return opt.value === $scope.rowLimit;
    });
    if (!isValidRowLimit) {
      $scope.rowLimit = null;
    }

    $scope.onRowLimitChange = function () {
      localStorage.setItem('sqlbr_row_limit', $scope.rowLimit === null ? 'null' : String($scope.rowLimit));
      $scope.currentPage = 1;

      // Apply new limit immediately for the current query text.
      if ($scope.isLoading) return;
      var currentSql = getActiveSql();
      if (currentSql) {
        $scope.executeQuery();
      }
    };

    // ── Database action handlers ──────────────────────────────────────────
    $scope.showDbInfo = function (db) {
      $scope.activeTab = 'columns';
      alert('Database: ' + db.name + '\nStatus: Connected\nTables: ' + db.tables.length);
    };

    $scope.showDbTables = function (db) {
      db.expanded = !db.expanded;
      if (db.expanded && (!db.tables || db.tables.length === 0)) {
        dbService.getTables(db.name).then(
          function (tables) {
            db.tables = tables;
            db.error = null;
            db.loading = false;
          },
          function (err) {
            db.error = err.data ? (err.data.error || err.data) : err.statusText;
            db.loading = false;
          }
        );
      }
    };

    // ── Table action handlers ─────────────────────────────────────────────
    $scope.showTableInfo = function (db, tbl) {
      $scope.activeTab = 'columns';
      $scope.selectTable(db, tbl);
    };

    var editor = null;
    var resizeStartY = 0;
    var resizeStartHeight = 0;
    var resizeMoveHandler = null;
    var resizeUpHandler = null;
    var documentShortcutHandler = null;
    var MIN_EDITOR_HEIGHT = 120;
    var MIN_RESULTS_HEIGHT = 170;
    var SPLITTER_HEIGHT = 8;

    function getEditorSelectionText() {
      if (!editor) return '';
      return editor.getSelection().trim();
    }

    // Custom hint function for SQL autocomplete (keywords + tables + columns)
    function sqlHintFunction(editor) {
      var cur = editor.getCursor();
      var token = editor.getTokenAt(cur);
      var line = editor.getLine(cur.line);
      var text = token.string;

      // Get the word being typed
      var start = token.start;
      var end = cur.ch;
      var word = line.substring(start, end).toUpperCase();

      if (!word || word.length < 1) return null;

      var hints = [];

      // SQL Keywords & functions (comprehensive)
      var keywords = [
        'SELECT', 'FROM', 'WHERE', 'JOIN', 'LEFT JOIN', 'RIGHT JOIN', 'INNER JOIN', 'OUTER JOIN', 'FULL OUTER JOIN',
        'ON', 'AND', 'OR', 'NOT', 'IN', 'LIKE', 'BETWEEN', 'IS', 'NULL', 
        'ORDER BY', 'GROUP BY', 'HAVING', 'LIMIT', 'OFFSET', 'UNION', 'UNION ALL',
        'DISTINCT', 'ASC', 'DESC', 
        'COUNT', 'SUM', 'AVG', 'MIN', 'MAX', 'ROUND', 'LENGTH', 'UPPER', 'LOWER', 'CONCAT', 'SUBSTRING', 'TRIM', 'REPLACE',
        'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 
        'EXISTS', 'INSERT', 'INTO', 'VALUES', 'UPDATE', 'SET', 'DELETE', 'WITH', 'AS',
        'CAST', 'COALESCE', 'IFNULL', 'DATE', 'NOW', 'YEAR', 'MONTH', 'DAY', 'IF'
      ];

      // Add matching keywords
      keywords.forEach(function (kw) {
        if (kw.indexOf(word) === 0) {
          hints.push({ text: kw + ' ', displayText: kw, className: 'cm-keyword' });
        }
      });

      // Add table names from current database
      if ($scope.databases && $scope.activeDb) {
        var activeDbObj = $scope.databases.find(function (db) { return db.name === $scope.activeDb; });
        if (activeDbObj && activeDbObj.tables) {
          activeDbObj.tables.forEach(function (tbl) {
            if (tbl.name.toUpperCase().indexOf(word) === 0) {
              hints.push({ text: tbl.name + ' ', displayText: tbl.name, className: 'cm-table' });
            }
          });
        }
      }

      // Show columns from the selected table
      if ($scope.tableColumns && $scope.tableColumns.length > 0) {
        $scope.tableColumns.forEach(function (col) {
          if (col.name.toUpperCase().indexOf(word) === 0) {
            hints.push({ text: col.name, displayText: col.name + ' (' + col.type + ')', className: 'cm-column' });
          }
        });
      }

      if (hints.length === 0) return null;

      return {
        from: { line: cur.line, ch: start },
        to: { line: cur.line, ch: end },
        list: hints
      };
    }

    $timeout(function () {
      function runExecuteQueryShortcut() {
        if ($scope.isLoading) return;
        $scope.$applyAsync($scope.executeQuery);
      }

      function isExecuteShortcut(event) {
        var isFunctionF5 = event.key === 'F5' || event.code === 'F5' || event.keyCode === 116 || event.which === 116;
        var isCtrlEnterCombo = event.key === 'Enter' && event.ctrlKey;
        var isMacRunCombo = event.metaKey && (event.key === 'r' || event.key === 'R' || event.code === 'KeyR' || event.keyCode === 82 || event.which === 82);
        var isF5Combo = isFunctionF5 && (event.ctrlKey || event.metaKey);
        return isCtrlEnterCombo || isMacRunCombo || isF5Combo;
      }

      function buildEditorKeys() {
        return {
          'Ctrl-Enter': function () { $scope.$applyAsync($scope.executeQuery); },
          'Cmd-R': function () { runExecuteQueryShortcut(); },
          'F5': function () { $scope.$applyAsync($scope.executeQuery); },
          'Ctrl-F5': function () { runExecuteQueryShortcut(); },
          'Cmd-F5': function () { runExecuteQueryShortcut(); },
          'Ctrl-Space': function (cm) { CodeMirror.showHint(cm, sqlHintFunction, { completeSingle: false }); },
          'Tab': function (cm) {
            var completion = cm.state && cm.state.completionActive;
            if (completion && completion.widget) {
              completion.widget.pick();
              cm.replaceSelection(' ', 'end');
              return;
            }
            cm.execCommand('insertSoftTab');
          }
        };
      }

      editor = CodeMirror.fromTextArea(document.getElementById('sqlTextarea'), {
        mode: 'text/x-sql',
        theme: $scope.themeMode === 'light' ? 'default' : 'monokai',
        lineNumbers: true,
        lineWrapping: true,
        indentUnit: 2,
        tabSize: 2,
        indentWithTabs: false,
        extraKeys: buildEditorKeys()
      });

      // Register custom hint function and custom Tab behavior
      editor.setOption('extraKeys', buildEditorKeys());

      // Browser refresh shortcuts can bypass CodeMirror key handling, so catch Ctrl+F5 at the document level.
      documentShortcutHandler = function (event) {
        var inEditor = editor && (editor.hasFocus() || (event.target && event.target.closest && event.target.closest('.CodeMirror')));
        if (!inEditor) return;

        if (isExecuteShortcut(event)) {
          event.preventDefault();
          event.stopPropagation();
          runExecuteQueryShortcut();
        }
      };
      document.addEventListener('keydown', documentShortcutHandler, true);

      // Watch for theme changes
      $scope.$watch(function () { return $rootScope.themeMode; }, function (newTheme) {
        if (editor) {
          editor.setOption('theme', newTheme === 'light' ? 'default' : 'monokai');
        }
      });

      // Show hints on typing
      editor.on('inputRead', function () {
        var cur = editor.getCursor();
        var token = editor.getTokenAt(cur);
        if (token.type === 'variable' || token.type === null || token.string.length > 0) {
          CodeMirror.showHint(editor, sqlHintFunction, { completeSingle: false });
        }
      });
    }, 250);

    function refreshHintTables() {
      // CodeMirror hints are updated dynamically
    }

    function getActiveSql() {
      if (!editor) return '';

      // If text is selected, run only the selection
      var selection = editor.getSelection().trim();
      if (selection) return selection;

      // No selection: find the statement the cursor is inside
      var fullText = editor.getValue();
      var cursor   = editor.getCursor();

      // Compute cursor's character offset in the full text
      var lines  = fullText.split('\n');
      var offset = 0;
      for (var i = 0; i < cursor.line; i++) {
        offset += lines[i].length + 1; // +1 for \n
      }
      offset += cursor.ch;

      // Split by semicolons (naïve but good enough for SQL browser use)
      var stmts  = [];
      var start  = 0;
      var inStr  = false;
      var strCh  = '';
      for (var j = 0; j < fullText.length; j++) {
        var ch = fullText[j];
        if (!inStr && (ch === "'" || ch === '"' || ch === '`')) {
          inStr = true; strCh = ch;
        } else if (inStr && ch === strCh && fullText[j - 1] !== '\\') {
          inStr = false;
        } else if (!inStr && ch === ';') {
          stmts.push({ text: fullText.slice(start, j), start: start, end: j });
          start = j + 1;
        }
      }
      // Trailing statement without semicolon
      var tail = fullText.slice(start).trim();
      if (tail) {
        stmts.push({ text: fullText.slice(start), start: start, end: fullText.length });
      }

      // Return the statement that contains the cursor
      for (var k = 0; k < stmts.length; k++) {
        var s = stmts[k];
        if (offset >= s.start && offset <= s.end) {
          var t = s.text.trim();
          if (t) return t;
        }
      }

      // Fallback: return whole content
      return fullText.trim();
    }

    function getFullEditorContent() {
      return editor ? editor.getValue() : '';
    }

    function setFullEditorContent(sql) {
      if (editor) editor.setValue(sql);
    }

    function getMaxEditorHeight() {
      var mainArea = document.getElementById('mainArea');
      if (!mainArea) return 600;

      var toolbar = mainArea.querySelector('.editor-toolbar');
      var toolbarHeight = toolbar ? toolbar.offsetHeight : 44;
      var maxHeight = mainArea.clientHeight - toolbarHeight - SPLITTER_HEIGHT - MIN_RESULTS_HEIGHT;

      return Math.max(MIN_EDITOR_HEIGHT, maxHeight);
    }

    function clampEditorHeight(height) {
      return Math.max(MIN_EDITOR_HEIGHT, Math.min(getMaxEditorHeight(), height));
    }

    $scope.startResultsResize = function ($event) {
      $event.preventDefault();
      resizeStartY = $event.clientY;
      resizeStartHeight = $scope.editorHeight;

      resizeMoveHandler = function (moveEvent) {
        var next = clampEditorHeight(resizeStartHeight + (moveEvent.clientY - resizeStartY));
        if (next !== $scope.editorHeight) {
          $scope.$applyAsync(function () {
            $scope.editorHeight = next;
          });
        }
      };

      resizeUpHandler = function () {
        document.removeEventListener('mousemove', resizeMoveHandler);
        document.removeEventListener('mouseup', resizeUpHandler);
        resizeMoveHandler = null;
        resizeUpHandler = null;

        if (editor) {
          $timeout(function () {
            editor.refresh();
          }, 0, false);
        }
      };

      document.addEventListener('mousemove', resizeMoveHandler);
      document.addEventListener('mouseup', resizeUpHandler);
    };

    // ── Load all databases ─────────────────────────────────────────────────
    $scope.loadDatabases = function () {
      $scope.loadingDatabases = true;
      $scope.statusMessage    = 'Loading databases…';

      dbService.getDatabases()
        .then(function (res) {
          // Preserve expanded state on refresh
          var prevExpanded = {};
          $scope.databases.forEach(function (d) {
            if (d.expanded) prevExpanded[d.name] = d.tables;
          });

          // Strict session scope: only show the connected database.
          $scope.databases = res.data.databases
            .filter(function (name) { return name === connInfo.database; })
            .map(function (name) {
              var prev = prevExpanded[name];
              return {
                name:     name,
                expanded: !!prev,
                tables:   prev || [],
                loading:  false,
                error:    ''
              };
            });

          if ($scope.databases.length === 0) {
            $scope.statusMessage = 'Connected database is not accessible. Reconnect.';
            return;
          }

          $scope.activeDb = connInfo.database;

          // If a schema is selected, make sure it is loaded and expanded.
          if ($scope.activeDb) {
            $scope.loadTablesForSchema($scope.activeDb);
          }

          $scope.statusMessage = $scope.databases.length + ' database(s) loaded.';
          refreshHintTables();
        })
        .catch(function (err) {
          var msg = (err.data && err.data.error) || 'Failed to load databases.';
          $scope.statusMessage = 'Error: ' + msg;

          // Session gone — go back to connect
          if (err.status === 400 || err.status === 401) {
            dbService.clearConnectionInfo();
            $location.path(err.status === 401 ? '/login' : '/connect');
          }
        })
        .finally(function () { $scope.loadingDatabases = false; });
    };

    // ── Load tables for selected schema from dropdown ─────────────────────
    $scope.loadTablesForSchema = function (schemaName) {
      if (!schemaName) return;

      var db = null;
      for (var i = 0; i < $scope.databases.length; i++) {
        if ($scope.databases[i].name === schemaName) {
          db = $scope.databases[i];
          break;
        }
      }

      if (!db) {
        $scope.statusMessage = 'Selected schema not found in current list.';
        return;
      }

      $scope.activeDb = db.name;
      db.expanded = true;

      if (db.tables.length) {
        db.error = '';
        $scope.statusMessage = 'Schema selected: ' + db.name + ' (' + db.tables.length + ' table(s)).';
        return;
      }

      db.loading = true;
      db.error = '';
      $scope.statusMessage = 'Loading tables for schema ' + db.name + '…';

      dbService.getTables(db.name)
        .then(function (res) {
          db.tables = res.data.tables;
          db.error = '';
          refreshHintTables();
          $scope.statusMessage = 'Schema selected: ' + db.name + ' (' + db.tables.length + ' table(s)).';
        })
        .catch(function (err) {
          db.error = (err.data && err.data.error) || 'Unable to load tables.';
          $scope.statusMessage = 'Error loading tables for ' + db.name;
        })
        .finally(function () {
          db.loading = false;
        });
    };

    $scope.onActiveDbChange = function () {
      $scope.selectedTable = null;
      $scope.tableColumns = [];
      $scope.loadTablesForSchema($scope.activeDb);
    };

    // ── Toggle database node in sidebar tree ──────────────────────────────
    $scope.toggleDatabase = function (db) {
      $scope.activeDb = db.name;
      db.error = '';

      if (db.expanded) { db.expanded = false; return; }
      if (db.tables.length) {
        db.expanded = true;
        db.error = '';
        $scope.statusMessage = 'Schema selected: ' + db.name + ' (' + db.tables.length + ' table(s)).';
        return;
      }

      db.loading = true;
      db.error = '';
      dbService.getTables(db.name)
        .then(function (res) {
          db.tables   = res.data.tables;
          db.expanded = true;
          db.error = '';
          refreshHintTables();
          $scope.statusMessage = 'Schema selected: ' + db.name + ' (' + db.tables.length + ' table(s));';
        })
        .catch(function (err) {
          db.error = (err.data && err.data.error) || 'Unable to load tables.';
          $scope.statusMessage = 'Error loading tables for ' + db.name;
        })
        .finally(function () { db.loading = false; });
    };

    // ── Select table (single click) — load columns ─────────────────────────
    $scope.selectTable = function (db, tbl) {
      $scope.activeDb      = db.name;
      $scope.selectedTable = tbl.name;
      $scope.tableColumns  = [];
      $scope.statusMessage = 'Loading columns for ' + db.name + '.' + tbl.name + '…';

      dbService.getColumns(db.name, tbl.name)
        .then(function (res) {
          $scope.tableColumns  = res.data.columns;
          $scope.activeTab     = 'columns';
          refreshHintTables();
          $scope.statusMessage = db.name + '.' + tbl.name + ' — ' + res.data.columns.length + ' column(s)';
        })
        .catch(function () {
          $scope.statusMessage = 'Could not load columns.';
        });
    };

    // ── Preview table (double-click) — SELECT * ────────────────────────────
    $scope.previewTable = function (db, tbl) {
      $scope.activeDb      = db.name;
      $scope.selectedTable = tbl.name;

      //newline character between "SELECT" and "FROM"

      var sql = 'SELECT *\nFROM `' + db.name + '`.`' + tbl.name + '`;';
      if (editor) {
        editor.setValue(sql);
        editor.focus();
      }

      $scope.executeQuery();
    };

    // ── Execute query ──────────────────────────────────────────────────────
    $scope.executeQuery = function (targetPage) {
      var requestedPage = Number.isFinite(targetPage) && targetPage > 0 ? targetPage : 1;
      var sql = ($scope.lastExecutedSql && requestedPage > 1) ? $scope.lastExecutedSql : getActiveSql();
      if (!sql) {
        $scope.queryError   = 'Please enter a SQL query.';
        $scope.activeTab    = 'messages';
        $scope.queryMessage = 'No query to execute.';
        return;
      }

      if (requestedPage === 1) {
        $scope.lastExecutedSql = sql;
      }
      $scope.currentPage = requestedPage;

      $scope.isLoading    = true;
      $scope.queryError   = null;
      $scope.queryResult  = null;
      $scope.queryMessage = '';
      $scope.activeTab    = 'results';
      $scope.displayLimit = 200;
      $scope.sortCol      = null;
      $scope.sortReverse  = false;
      $scope.statusMessage = 'Executing…';

      var t0 = Date.now();

      // Enforce: always query against the connected database only
      var queryDb = connInfo.database || $scope.activeDb;

      dbService.executeQuery(sql, queryDb, $scope.rowLimit, $scope.currentPage)
        .then(function (res) {
          $scope.executionTime = Date.now() - t0;
          var responseData = res.data || {};
          var appliedLimit = responseData.limitRows || $scope.rowLimit;

          // Client-side hard cap fallback to guarantee visible rows obey Limit Rows.
          if (Array.isArray(responseData.rows) && Number.isFinite(appliedLimit) && appliedLimit > 0 && responseData.rows.length > appliedLimit) {
            responseData.rows = responseData.rows.slice(0, appliedLimit);
            responseData.rowCount = responseData.rows.length;
            responseData.truncated = true;
            responseData.limitRows = appliedLimit;
          }

          if (responseData.paginated) {
            $scope.currentPage = responseData.page || $scope.currentPage;
            $scope.displayLimit = Array.isArray(responseData.rows) ? responseData.rows.length : 200;
          }

          $scope.queryResult = responseData;

          if (responseData.affectedRows !== undefined && responseData.affectedRows !== null) {
            // Push to frontend undo stack if backend captured an undo action
            if (responseData.undoAvailable) {
              var capturedSql = sql;
              undoService.push({
                type: responseData.insertId !== null ? 'INSERT' : 'UPDATE',
                description: (responseData.insertId !== null ? 'INSERT' : 'UPDATE') +
                  ' on ' + (connInfo.database || $scope.activeDb),
                sql: capturedSql,
                timestamp: new Date(),
                undo: function () { return dbService.undoLastQuery(); },
                redo: function () { return dbService.executeQuery(capturedSql, connInfo.database || $scope.activeDb, $scope.rowLimit, 1); }
              });
            }

            $scope.queryMessage =
              'Query OK — ' + responseData.affectedRows + ' row(s) affected in ' +
              $scope.executionTime + ' ms.' +
              (responseData.insertId ? ('\nInsert ID: ' + responseData.insertId) : '') +
              (responseData.undoNote ? ('\n' + responseData.undoNote) : '');
            $scope.statusMessage = responseData.affectedRows + ' row(s) affected | ' + $scope.executionTime + ' ms';
            $scope.activeTab = 'messages';
          } else {
            $scope.queryMessage  =
              'Query OK — ' + responseData.rowCount + ' row(s) returned in ' +
              $scope.executionTime + ' ms.' +
              (responseData.paginated
                ? ('\nPage ' + responseData.page + ' of ' + responseData.totalPages +
                   ' (' + responseData.totalRows + ' total row(s)).')
                : (responseData.truncated ? '\nNote: results capped at ' + appliedLimit + ' rows.' : ''));
            $scope.statusMessage = responseData.rowCount + ' row(s) | ' + $scope.executionTime + ' ms' +
              (responseData.paginated ? (' | page ' + responseData.page + '/' + responseData.totalPages) : '');
            $scope.activeTab = 'results';
          }
        })
        .catch(function (err) {
          $scope.executionTime = Date.now() - t0;
          $scope.queryError    = (err.data && err.data.error) || 'Query failed.';
          $scope.queryMessage  = 'Error (' + $scope.executionTime + ' ms):\n' + $scope.queryError;
          $scope.statusMessage = 'Error — ' + $scope.queryError;
          $scope.activeTab     = 'messages';
        })
        .finally(function () {
          $scope.isLoading = false;
          $scope.loadActivityHistory();
        });
    };

    $scope.nextPage = function () {
      if ($scope.isLoading || !$scope.queryResult || !$scope.queryResult.hasNextPage) return;
      $scope.executeQuery(($scope.queryResult.page || 1) + 1);
    };

    $scope.prevPage = function () {
      if ($scope.isLoading || !$scope.queryResult || !$scope.queryResult.hasPrevPage) return;
      $scope.executeQuery(($scope.queryResult.page || 1) - 1);
    };

    $scope.firstPage = function () {
      if ($scope.isLoading || !$scope.queryResult || !$scope.queryResult.paginated || ($scope.queryResult.page || 1) <= 1) return;
      $scope.executeQuery(1);
    };

    $scope.lastPage = function () {
      if ($scope.isLoading || !$scope.queryResult || !$scope.queryResult.paginated) return;
      var totalPages = Number($scope.queryResult.totalPages || 1);
      if (totalPages <= 1 || ($scope.queryResult.page || 1) >= totalPages) return;
      $scope.executeQuery(totalPages);
    };

    $scope.goToPage = function () {
      if ($scope.isLoading || !$scope.queryResult || !$scope.queryResult.paginated) return;
      var totalPages = Number($scope.queryResult.totalPages || 1);
      var requested = Number.parseInt($scope.jumpToPage, 10);
      if (!Number.isFinite(requested)) return;
      var target = Math.max(1, Math.min(requested, totalPages));
      if (target === ($scope.queryResult.page || 1)) return;
      $scope.executeQuery(target);
    };

    // ── Undo/Redo helpers (delegates to undoService + backend) ────────────
    $scope.canUndo = function () { return undoService.canUndo(); };
    $scope.canRedo = function () { return undoService.canRedo(); };

    $scope.undoLastQuery = function () {
      if ($scope.isLoading || !undoService.canUndo()) return;
      var action = undoService.undo();
      if (!action) return;

      $scope.isLoading = true;
      $scope.queryError = null;
      $scope.statusMessage = 'Rolling back: ' + action.description + '…';

      action.undo()
        .then(function (res) {
          var data = res.data || {};
          var affected = Number(data.affectedRows || 0);
          $scope.queryMessage =
            (data.message || 'Rollback completed.') +
            '\nRows affected: ' + affected;
          $scope.statusMessage = 'Rollback completed (' + affected + ' row(s))';
          $scope.activeTab = 'messages';
          $scope.queryResult = null;
        })
        .catch(function (err) {
          // Re-push action back so it can be retried
          undoService.push(action);
          $scope.queryError = (err.data && err.data.error) || 'Rollback failed.';
          $scope.queryMessage = 'Rollback error:\n' + $scope.queryError;
          $scope.statusMessage = 'Rollback failed';
          $scope.activeTab = 'messages';
        })
        .finally(function () { $scope.isLoading = false; });
    };

    $scope.redoLastQuery = function () {
      if ($scope.isLoading || !undoService.canRedo()) return;
      var action = undoService.redo();
      if (!action) return;

      $scope.isLoading = true;
      $scope.queryError = null;
      $scope.statusMessage = 'Redoing: ' + action.description + '…';

      action.redo()
        .then(function (res) {
          var data = res.data || {};
          $scope.queryMessage = 'Redo OK — ' + action.description;
          $scope.statusMessage = 'Redo completed';
          $scope.activeTab = 'messages';
          $scope.queryResult = null;
        })
        .catch(function (err) {
          // Re-push redo back on failure
          undoService.undo();
          $scope.queryError = (err.data && err.data.error) || 'Redo failed.';
          $scope.queryMessage = 'Redo error:\n' + $scope.queryError;
          $scope.statusMessage = 'Redo failed';
          $scope.activeTab = 'messages';
        })
        .finally(function () { $scope.isLoading = false; });
    };

    // ── Sort results by column header click ───────────────────────────────
    $scope.sortResults = function (col) {
      if ($scope.sortCol === col) {
        $scope.sortReverse = !$scope.sortReverse;
      } else {
        $scope.sortCol     = col;
        $scope.sortReverse = false;
      }
    };

    $scope.formatDuration = function (ms) {
      var value = Number(ms);
      if (!Number.isFinite(value) || value < 0) return '—';
      if (value < 1000) return value + ' ms';
      var sec = value / 1000;
      if (sec < 60) return sec.toFixed(1) + ' s';
      var min = Math.floor(sec / 60);
      var remSec = Math.round(sec % 60);
      return min + 'm ' + remSec + 's';
    };

    $scope.loadActivityHistory = function () {
      if ($scope.historyLoading) return;
      $scope.historyLoading = true;
      $scope.historyError = null;

      dbService.getActivityHistory(1000)
        .then(function (res) {
          var events = (res.data && Array.isArray(res.data.events)) ? res.data.events : [];
          var allowedTypes = {
            view_query: true,
            query_success: true,
            query_failed: true,
            undo_success: true,
            undo_failed: true
          };

          $scope.activityHistory = events
            .filter(function (ev) {
              if (!ev || !allowedTypes[ev.type]) return false;
              if (ev.type === 'undo_success' || ev.type === 'undo_failed') return true;
              return Boolean(ev.sql);
            })
            .map(function (ev) {
              var role = (ev.role || '').toLowerCase() === 'admin' ? 'admin' : 'user';
              var actionText = ev.sql;

              if (ev.type === 'undo_success') {
                actionText = 'UNDO: ' + (ev.description || 'Undo completed');
              } else if (ev.type === 'undo_failed') {
                actionText = 'UNDO FAILED: ' + (ev.reason || ev.error || 'Undo failed');
              }

              return {
                ts: ev.ts || null,
                sql: actionText || '—',
                durationMs: ev.durationMs,
                userRole: (ev.username || 'unknown') + ' (' + role + ')'
              };
            });
        })
        .catch(function (err) {
          $scope.historyError = (err.data && err.data.error) || 'Failed to load activity history.';
          $scope.activityHistory = [];
        })
        .finally(function () {
          $scope.historyLoading = false;
        });
    };

    $scope.openActivityTab = function () {
      $scope.activeTab = 'activity';
      $scope.loadActivityHistory();
    };

    // ── Clear editor ───────────────────────────────────────────────────────
    $scope.clearEditor = function () {
      setFullEditorContent('');
      if (editor) editor.focus();
      $scope.queryResult   = null;
      $scope.queryError    = null;
      $scope.queryMessage  = '';
      $scope.activeTab     = 'results';
      $scope.statusMessage = 'Ready';
    };

    // ── Uppercase SQL keywords (basic formatter) ───────────────────────────
    $scope.formatSql = function () {
      var KEYWORDS = [
        'SELECT', 'FROM', 'WHERE', 'AND', 'OR', 'NOT', 'IN', 'IS', 'NULL',
        'ORDER BY', 'GROUP BY', 'HAVING', 'LIMIT', 'OFFSET',
        'JOIN', 'LEFT JOIN', 'RIGHT JOIN', 'INNER JOIN', 'OUTER JOIN', 'ON',
        'AS', 'DISTINCT', 'COUNT', 'SUM', 'AVG', 'MAX', 'MIN',
        'LIKE', 'BETWEEN', 'EXISTS', 'UNION', 'SHOW', 'DESCRIBE', 'EXPLAIN',
        'TABLES', 'DATABASES', 'COLUMNS'
      ];
      var sql = getFullEditorContent();
      if (!sql) return;
      KEYWORDS.forEach(function (kw) {
        sql = sql.replace(new RegExp('\\b' + kw + '\\b', 'gi'), kw);
      });
      setFullEditorContent(sql);
    };

    function buildCsvFromRows(cols, rows) {
      if (!Array.isArray(cols) || cols.length === 0 || !Array.isArray(rows) || rows.length === 0) return '';

      var csv = cols.map(function (c) { return '"' + c + '"'; }).join(',') + '\n';
      rows.forEach(function (row) {
        csv += cols.map(function (col) {
          var v = row[col];
          if (v === null || v === undefined) return '';
          return '"' + String(v).replace(/"/g, '""') + '"';
        }).join(',') + '\n';
      });

      return csv;
    }

    function downloadCsv(csv, fileName) {
      if (!csv) return;
      var blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
      var url  = URL.createObjectURL(blob);
      var a    = document.createElement('a');
      a.href       = url;
      a.download   = fileName || 'query-results.csv';
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    }

    $scope.exportCurrentPageCsv = function () {
      if (!$scope.queryResult || !$scope.queryResult.rows.length) return;
      var csv = buildCsvFromRows($scope.queryResult.columns, $scope.queryResult.rows);
      downloadCsv(csv, 'query-results-current-page.csv');
    };

    $scope.exportAllRowsCsv = function () {
      var sql = $scope.lastExecutedSql || getActiveSql();
      if (!sql) {
        alert('Run a query first before exporting all rows.');
        return;
      }

      var queryDb = connInfo.database || $scope.activeDb;
      var originalStatus = $scope.statusMessage;
      $scope.statusMessage = 'Preparing full CSV export…';

      dbService.executeQuery(sql, queryDb, null, 1)
        .then(function (res) {
          var data = res.data || {};
          var csv = buildCsvFromRows(data.columns || [], data.rows || []);
          downloadCsv(csv, 'query-results-all-rows.csv');
          $scope.statusMessage = 'CSV export completed';
        })
        .catch(function (err) {
          $scope.queryError = (err.data && err.data.error) || 'CSV export failed.';
          $scope.queryMessage = 'Export error: ' + $scope.queryError;
          $scope.statusMessage = 'Export failed';
          $scope.activeTab = 'messages';
        })
        .finally(function () {
          if ($scope.statusMessage === 'Preparing full CSV export…') {
            $scope.statusMessage = originalStatus;
          }
        });
    };

    // ── Disconnect (keep app session, go back to /connect) ─────────────────
    $scope.disconnect = function () {
      undoService.clear();
      dbService.disconnect().finally(function () {
        dbService.clearConnectionInfo();
        $location.path('/connect');
      });
    };

    // ── Full logout ────────────────────────────────────────────────────────
    $scope.logout = function () {
      undoService.clear();
      var sessionId = dbService.getSessionId();
      dbService.disconnect().finally(function () {
        authService.logoutServer(sessionId)
          .finally(function () {
            dbService.clearConnectionInfo();
            authService.logout();
            $location.path('/login');
          });
      });
    };

    // ── Bootstrap: load databases on view ready ────────────────────────────
    $scope.loadDatabases();

    $scope.$on('$destroy', function () {
      if (resizeMoveHandler) {
        document.removeEventListener('mousemove', resizeMoveHandler);
      }
      if (resizeUpHandler) {
        document.removeEventListener('mouseup', resizeUpHandler);
      }
      if (documentShortcutHandler) {
        document.removeEventListener('keydown', documentShortcutHandler, true);
      }
    });

  }
]);
