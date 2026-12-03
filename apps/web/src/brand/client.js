/**
 * Local client plugin: fill the supported sidebar brand slots with the
 * HelmHarness name and a simple helm mark.
 *
 * This is the same extension point the upstream ui-brand-official package uses
 * (sidebar.brand.mark / sidebar.brand.name); no upstream bundle or node_modules
 * file is modified. The module-loader factory form is the published client
 * bundle contract (window.__ModuleLoader__.load).
 */
(function () {
  window.__ModuleLoader__.load({
    id: '@helmharness/brand',
    factory: function (require) {
      var React = require('react')

      function HelmBrandMark(props) {
        var size = props && typeof props.size === 'number' ? props.size : 24
        return React.createElement(
          'svg',
          {
            width: size,
            height: size,
            viewBox: '0 0 24 24',
            'aria-hidden': 'true',
            focusable: 'false',
            style: { display: 'block', color: 'currentColor' }
          },
          React.createElement('circle', {
            cx: 12, cy: 12, r: 8.5, fill: 'none', stroke: 'currentColor', strokeWidth: 1.4
          }),
          React.createElement('path', {
            d: 'M12 2.5v19M2.5 12h19M5.3 5.3l13.4 13.4M18.7 5.3 5.3 18.7',
            fill: 'none', stroke: 'currentColor', strokeWidth: 1.2, strokeLinecap: 'round'
          })
        )
      }

      function HelmBrandName() {
        return React.createElement(
          'span',
          { style: { letterSpacing: '0.01em' } },
          'HelmHarness'
        )
      }

      function apply(ctx) {
        ctx.slots.inject('sidebar.brand.mark', function () {
          return ctx.slots.inject('sidebar.brand.name', function* () {
            yield ctx.slots.register({ name: 'sidebar.brand.mark' }, HelmBrandMark)
            yield ctx.slots.register({ name: 'sidebar.brand.name' }, HelmBrandName)
          })
        })
      }

      return { name: 'helmharness-brand', inject: ['slots'], apply: apply }
    }
  })
})()
