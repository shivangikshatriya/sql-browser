/**
 * undoService — Frontend undo/redo stack for write actions.
 *
 * Architecture (per article recommendation):
 *  - Frontend maintains its own undo/redo stacks for instant UI feedback
 *  - Each action stores a description and an undo function that calls the backend
 *  - Backend is the source of truth; frontend stack mirrors it
 *
 * Interface:
 *   push(action)   — record a successfully executed write action
 *   undo()         — pop last action, return it (caller executes action.undo())
 *   redo()         — pop last undone action, return it (caller executes action.redo())
 *   canUndo()      — boolean
 *   canRedo()      — boolean
 *   peek()         — look at last action without popping
 *   clear()        — wipe both stacks (e.g. on disconnect)
 *   getHistory()   — returns copy of undo stack for display
 *
 * Each action object shape:
 * {
 *   type:        'INSERT' | 'UPDATE',
 *   description: 'INSERT into test.employee_finance',
 *   sql:         original SQL string,
 *   timestamp:   Date,
 *   undo:        function() → Promise  (calls backend /api/db/undo-last)
 *   redo:        function() → Promise  (re-executes original sql via backend)
 * }
 */
app.factory('undoService', [function () {

  var MAX_HISTORY = 100;

  var undoStack = [];   // actions that can be undone
  var redoStack = [];   // actions that were undone and can be redone

  return {

    /**
     * Push a successfully executed write action onto the undo stack.
     * Clears redo stack (new action invalidates redo history).
     */
    push: function (action) {
      undoStack.push(action);
      if (undoStack.length > MAX_HISTORY) {
        undoStack.shift();
      }
      redoStack = [];
    },

    /**
     * Pop the last action from the undo stack.
     * Moves it to redo stack so it can be redone.
     * Returns the action object (caller is responsible for calling action.undo()).
     */
    undo: function () {
      var action = undoStack.pop();
      if (!action) return null;
      redoStack.push(action);
      return action;
    },

    /**
     * Pop the last undone action from redo stack.
     * Moves it back to undo stack.
     * Returns the action object (caller is responsible for calling action.redo()).
     */
    redo: function () {
      var action = redoStack.pop();
      if (!action) return null;
      undoStack.push(action);
      return action;
    },

    /** Whether there is anything to undo. */
    canUndo: function () {
      return undoStack.length > 0;
    },

    /** Whether there is anything to redo. */
    canRedo: function () {
      return redoStack.length > 0;
    },

    /** Peek at the last action without removing it. */
    peek: function () {
      return undoStack.length ? undoStack[undoStack.length - 1] : null;
    },

    /** Clear both stacks (call on disconnect/logout). */
    clear: function () {
      undoStack = [];
      redoStack = [];
    },

    /** Returns a shallow copy of the undo stack for display purposes. */
    getHistory: function () {
      return undoStack.slice();
    },

    /** Returns undo stack length for badge display. */
    undoCount: function () {
      return undoStack.length;
    },

    /** Returns redo stack length. */
    redoCount: function () {
      return redoStack.length;
    }

  };
}]);
