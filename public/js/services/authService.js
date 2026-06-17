app.factory('authService', ['$http', '$window', function ($http, $window) {

  var TOKEN_KEY = 'sqlbr_token';
  var USER_KEY  = 'sqlbr_user';

  return {

    login: function (username, password) {
      return $http.post('/api/auth/login', { username: username, password: password });
    },

    logoutServer: function (sessionId) {
      return $http.post('/api/auth/logout', { sessionId: sessionId || null });
    },

    logout: function () {
      $window.localStorage.removeItem(TOKEN_KEY);
      $window.localStorage.removeItem(USER_KEY);
    },

    setToken: function (token) {
      $window.localStorage.setItem(TOKEN_KEY, token);
    },

    getToken: function () {
      return $window.localStorage.getItem(TOKEN_KEY);
    },

    setUser: function (user) {
      $window.localStorage.setItem(USER_KEY, JSON.stringify(user));
    },

    getUser: function () {
      try { return JSON.parse($window.localStorage.getItem(USER_KEY)); }
      catch (e) { return null; }
    },

    /** Client-side expiry check on the JWT payload. */
    isLoggedIn: function () {
      var token = this.getToken();
      if (!token) return false;
      try {
        var payload = JSON.parse(atob(token.split('.')[1]));
        return payload.exp > Math.floor(Date.now() / 1000);
      } catch (e) { return false; }
    }

  };
}]);
