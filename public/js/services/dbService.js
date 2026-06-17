app.factory('dbService', ['$http', '$window', function ($http, $window) {

  var SESSION_KEY  = 'sqlbr_session';
  var CONN_KEY     = 'sqlbr_conn_info';

  return {

    connect: function (data) {
      return $http.post('/api/db/connect', data);
    },

    disconnect: function () {
      var sid = this.getSessionId();
      return $http.post('/api/db/disconnect', { sessionId: sid });
    },

    getDatabases: function () {
      return $http.get('/api/db/databases');
    },

    getTables: function (database) {
      return $http.get('/api/db/tables/' + encodeURIComponent(database));
    },

    getColumns: function (database, table) {
      return $http.get(
        '/api/db/columns/' + encodeURIComponent(database) + '/' + encodeURIComponent(table)
      );
    },

    executeQuery: function (sql, database, rowLimit, page) {
      return $http.post('/api/db/query', {
        sql: sql,
        database: database || null,
        rowLimit: rowLimit,
        page: page || 1
      });
    },

    undoLastQuery: function () {
      return $http.post('/api/db/undo-last', {});
    },

    getActivityHistory: function (limit) {
      var params = { limit: limit || 200 };
      return $http.get('/api/db/activity-history', { params: params });
    },

    setSessionId: function (id) {
      $window.localStorage.setItem(SESSION_KEY, id);
    },

    getSessionId: function () {
      return $window.localStorage.getItem(SESSION_KEY);
    },

    setConnectionInfo: function (info) {
      $window.localStorage.setItem(CONN_KEY, JSON.stringify(info));
    },

    getConnectionInfo: function () {
      try { return JSON.parse($window.localStorage.getItem(CONN_KEY)); }
      catch (e) { return null; }
    },

    clearConnectionInfo: function () {
      $window.localStorage.removeItem(SESSION_KEY);
      $window.localStorage.removeItem(CONN_KEY);
    }

  };
}]);
